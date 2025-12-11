import 'dotenv/config';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { createReadStream, unlinkSync, mkdirSync, existsSync, statSync } from 'fs';
import { basename } from 'path';

const {
  TUYA_CLIENT_ID,
  TUYA_CLIENT_SECRET,
  DEVICE_ID,
  TUYA_API_BASE = 'https://openapi.tuyaus.com',
  OUTPUT_DIR = './recordings',
  // S3 Configuration
  S3_ENDPOINT,
  S3_REGION = 'auto',
  S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY,
  S3_BUCKET,
  S3_PREFIX = 'camera-recordings',
  // Recording settings
  SEGMENT_DURATION_SECONDS = '3600', // 1 hour default
  DELETE_AFTER_UPLOAD = 'true',
  S3_RETENTION_DAYS = '365' // Days to keep recordings in S3
} = process.env;

let ffmpegProcess = null;
let isShuttingDown = false;
let currentOutputFile = null;

// Initialize S3 client
const s3Client = S3_ENDPOINT ? new S3Client({
  endpoint: S3_ENDPOINT,
  region: S3_REGION,
  credentials: {
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY
  },
  forcePathStyle: true // Required for most S3-compatible services
}) : null;

// Generate signature for Tuya Cloud API
function generateSign(clientId, timestamp, accessToken, secretKey, stringToSign) {
  const str = clientId + accessToken + timestamp + stringToSign;
  return crypto.createHmac('sha256', secretKey).update(str).digest('hex').toUpperCase();
}

// Make authenticated request to Tuya Cloud API
async function tuyaRequest(method, path, accessToken = '', body = null) {
  const timestamp = Date.now().toString();

  let stringToSign = method + '\n';
  stringToSign += crypto.createHash('sha256').update(body ? JSON.stringify(body) : '').digest('hex') + '\n';
  stringToSign += '\n';
  stringToSign += path;

  const sign = generateSign(TUYA_CLIENT_ID, timestamp, accessToken, TUYA_CLIENT_SECRET, stringToSign);

  const headers = {
    'client_id': TUYA_CLIENT_ID,
    'sign': sign,
    'sign_method': 'HMAC-SHA256',
    't': timestamp,
    'Content-Type': 'application/json'
  };

  if (accessToken) {
    headers['access_token'] = accessToken;
  }

  const response = await fetch(`${TUYA_API_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  return response.json();
}

// Get access token
async function getAccessToken() {
  const result = await tuyaRequest('GET', '/v1.0/token?grant_type=1');

  if (!result.success) {
    throw new Error(`Failed to get access token: ${result.msg}`);
  }

  return result.result.access_token;
}

// Get camera RTSP URL
async function getCameraRTSPUrl(deviceId, accessToken) {
  const path = `/v1.0/devices/${deviceId}/stream/actions/allocate`;
  const body = { type: 'rtsp' };

  const result = await tuyaRequest('POST', path, accessToken, body);

  if (!result.success) {
    throw new Error(`Failed to get RTSP URL: ${result.msg} (code: ${result.code})`);
  }

  return result.result;
}

// Generate timestamped filename
function generateFilename() {
  const now = new Date();
  const timestamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, -5);
  return `${OUTPUT_DIR}/recording_${timestamp}.mp4`;
}

// Check if file exists and has content
function fileExistsWithContent(filePath) {
  try {
    const stats = statSync(filePath);
    return stats.size > 0;
  } catch {
    return false;
  }
}

// Upload file to S3
async function uploadToS3(filePath) {
  if (!s3Client) {
    console.log('S3 not configured, skipping upload.');
    return false;
  }

  if (!filePath || !fileExistsWithContent(filePath)) {
    console.log('No valid file to upload.');
    return false;
  }

  const fileName = basename(filePath);
  const key = `${S3_PREFIX}/${fileName}`;

  console.log(`Uploading ${fileName} to S3...`);

  try {
    const fileStream = createReadStream(filePath);

    await s3Client.send(new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      Body: fileStream,
      ContentType: 'video/mp4'
    }));

    console.log(`✓ Uploaded to s3://${S3_BUCKET}/${key}`);

    // Delete local file after successful upload
    if (DELETE_AFTER_UPLOAD === 'true') {
      unlinkSync(filePath);
      console.log(`✓ Deleted local file: ${filePath}`);
    }

    return true;
  } catch (error) {
    console.error(`✗ Failed to upload ${fileName}:`, error.message);
    return false;
  }
}

// Clean up old recordings from S3 based on retention policy
async function cleanupOldRecordings() {
  if (!s3Client) {
    return;
  }

  const retentionDays = parseInt(S3_RETENTION_DAYS, 10);
  if (retentionDays <= 0) {
    console.log('[CLEANUP] Retention disabled (S3_RETENTION_DAYS <= 0)');
    return;
  }

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

  console.log(`[CLEANUP] Checking for recordings older than ${retentionDays} days (before ${cutoffDate.toISOString()})...`);

  try {
    let continuationToken;
    let totalDeleted = 0;

    do {
      // List objects in the bucket with our prefix
      const listResponse = await s3Client.send(new ListObjectsV2Command({
        Bucket: S3_BUCKET,
        Prefix: S3_PREFIX + '/',
        ContinuationToken: continuationToken
      }));

      if (!listResponse.Contents || listResponse.Contents.length === 0) {
        break;
      }

      // Find objects older than retention period
      const objectsToDelete = listResponse.Contents
        .filter(obj => obj.LastModified && obj.LastModified < cutoffDate)
        .map(obj => ({ Key: obj.Key }));

      if (objectsToDelete.length > 0) {
        // Delete old objects in batches (S3 allows max 1000 per request)
        const batchSize = 1000;
        for (let i = 0; i < objectsToDelete.length; i += batchSize) {
          const batch = objectsToDelete.slice(i, i + batchSize);

          await s3Client.send(new DeleteObjectsCommand({
            Bucket: S3_BUCKET,
            Delete: { Objects: batch }
          }));

          totalDeleted += batch.length;
        }
      }

      continuationToken = listResponse.IsTruncated ? listResponse.NextContinuationToken : undefined;
    } while (continuationToken);

    if (totalDeleted > 0) {
      console.log(`[CLEANUP] ✓ Deleted ${totalDeleted} old recording(s)`);
    } else {
      console.log('[CLEANUP] No old recordings to delete');
    }
  } catch (error) {
    console.error('[CLEANUP] ✗ Failed to clean up old recordings:', error.message);
  }
}

// Custom error class for stream not found
class StreamNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StreamNotFoundError';
  }
}

// Record a single segment
function recordSegment(rtspUrl, outputFile, durationSeconds) {
  return new Promise((resolve, reject) => {
    console.log(`\n[${new Date().toISOString()}] Starting recording segment: ${outputFile}`);
    console.log(`Duration: ${durationSeconds} seconds (${(durationSeconds / 3600).toFixed(1)} hours)`);

    currentOutputFile = outputFile;
    let stderrOutput = '';

    ffmpegProcess = spawn('ffmpeg', [
      '-rtsp_transport', 'tcp',
      '-i', rtspUrl,
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-f', 'mp4',
      '-movflags', '+faststart',
      '-t', durationSeconds.toString(), // Limit duration
      '-y', // Overwrite output file
      outputFile
    ], {
      stdio: ['pipe', 'pipe', 'pipe']
    });

    // Capture stderr to detect stream errors
    ffmpegProcess.stderr.on('data', (data) => {
      const text = data.toString();
      stderrOutput += text;
      // Print ffmpeg output
      process.stderr.write(data);
    });

    // Pipe stdout
    ffmpegProcess.stdout.on('data', (data) => {
      process.stdout.write(data);
    });

    ffmpegProcess.on('close', (code) => {
      const wasShuttingDown = isShuttingDown;
      ffmpegProcess = null;
      currentOutputFile = null;

      // Check for 404 Stream Not Found error
      if (stderrOutput.includes('404 Not Found') ||
          stderrOutput.includes('Stream not found') ||
          stderrOutput.includes('404 Stream Not Found')) {
        reject(new StreamNotFoundError('RTSP stream not found (404)'));
        return;
      }

      if (code === 0 || code === 255 || wasShuttingDown) {
        console.log(`[${new Date().toISOString()}] Segment saved: ${outputFile}`);
        resolve(outputFile);
      } else {
        reject(new Error(`ffmpeg exited with code ${code}`));
      }
    });

    ffmpegProcess.on('error', (err) => {
      ffmpegProcess = null;
      currentOutputFile = null;
      reject(new Error(`Failed to start ffmpeg: ${err.message}`));
    });
  });
}

// Stop current recording gracefully
function stopRecording() {
  return new Promise((resolve) => {
    if (ffmpegProcess) {
      console.log('\nStopping current recording...');

      const onClose = () => resolve();
      ffmpegProcess.once('close', onClose);

      // Send 'q' to ffmpeg to quit gracefully
      ffmpegProcess.stdin.write('q');

      // Fallback: force kill after 10 seconds
      setTimeout(() => {
        if (ffmpegProcess) {
          ffmpegProcess.kill('SIGKILL');
        }
      }, 10000);
    } else {
      resolve();
    }
  });
}

// Get fresh RTSP URL (with new access token)
async function refreshRtspUrl() {
  console.log('\n[REFRESH] Getting new access token...');
  const accessToken = await getAccessToken();
  console.log('[REFRESH] Access token obtained.');

  console.log(`[REFRESH] Getting new RTSP URL for device: ${DEVICE_ID}...`);
  const streamInfo = await getCameraRTSPUrl(DEVICE_ID, accessToken);
  console.log('[REFRESH] New RTSP URL obtained.');

  return streamInfo.url;
}

// Main recording loop
async function recordingLoop(initialRtspUrl) {
  const durationSeconds = parseInt(SEGMENT_DURATION_SECONDS, 10);
  let rtspUrl = initialRtspUrl;

  while (!isShuttingDown) {
    const outputFile = generateFilename();

    try {
      await recordSegment(rtspUrl, outputFile, durationSeconds);

      // Upload completed segment and cleanup old recordings in background
      if (!isShuttingDown) {
        (async () => {
          try {
            await uploadToS3(outputFile);
            await cleanupOldRecordings();
          } catch (err) {
            console.error('Background upload/cleanup error:', err.message);
          }
        })();
      }
    } catch (error) {
      if (isShuttingDown) continue;

      // Handle 404 Stream Not Found - refresh RTSP URL
      if (error instanceof StreamNotFoundError) {
        console.error(`\n[ERROR] ${error.message}`);
        console.log('[RECOVERY] RTSP stream expired, refreshing URL...');

        try {
          rtspUrl = await refreshRtspUrl();
          console.log('[RECOVERY] Successfully obtained new RTSP URL, resuming recording...');
          continue; // Immediately retry with new URL
        } catch (refreshError) {
          console.error('[RECOVERY] Failed to refresh RTSP URL:', refreshError.message);
          console.log('[RECOVERY] Retrying in 10 seconds...');
          await new Promise(r => setTimeout(r, 10000));
        }
      } else {
        console.error('Recording error:', error.message);
        console.log('Retrying in 5 seconds...');
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }
}

// Graceful shutdown handler
function setupGracefulShutdown() {
  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`\n\n=== Shutting down gracefully (${signal}) ===`);

    // Capture the current output file BEFORE stopping (it gets nulled on close)
    const fileToUpload = currentOutputFile;

    await stopRecording();

    // Upload the final segment if it exists and has content
    if (fileToUpload && fileExistsWithContent(fileToUpload)) {
      console.log('Uploading final segment...');
      await uploadToS3(fileToUpload);
    } else {
      console.log('No final segment to upload.');
    }

    console.log('Shutdown complete.');
    process.exit(0);
  };

  // Wrapper to keep the process alive while async shutdown runs
  // Without this, Node.js may exit before the upload completes
  const handleSignal = (signal) => {
    // Keep event loop alive with a timer that we'll never reach
    const keepAlive = setInterval(() => {}, 1000 * 60 * 60);

    shutdown(signal)
      .catch((err) => {
        console.error('Shutdown error:', err.message);
      })
      .finally(() => {
        clearInterval(keepAlive);
        process.exit(0);
      });
  };

  // Handle common termination signals
  process.on('SIGINT', () => handleSignal('SIGINT'));   // Ctrl-C
  process.on('SIGTERM', () => handleSignal('SIGTERM')); // Docker stop, kill
  process.on('SIGHUP', () => handleSignal('SIGHUP'));   // Terminal closed
}

// Ensure output directory exists
function ensureOutputDir() {
  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    console.log(`Created output directory: ${OUTPUT_DIR}`);
  }
}

// Main execution
async function main() {
  setupGracefulShutdown();
  ensureOutputDir();

  console.log('=== Tuya Camera DVR ===');
  console.log(`Segment duration: ${SEGMENT_DURATION_SECONDS} seconds`);
  console.log(`Output directory: ${OUTPUT_DIR}`);
  console.log(`S3 upload: ${s3Client ? 'enabled' : 'disabled'}`);
  if (s3Client) {
    console.log(`S3 bucket: ${S3_BUCKET}`);
    console.log(`S3 prefix: ${S3_PREFIX}`);
    console.log(`S3 retention: ${S3_RETENTION_DAYS} days`);
  }
  console.log('');

  try {
    console.log('Getting access token...');
    const accessToken = await getAccessToken();
    console.log('Access token obtained.');

    console.log(`Getting RTSP URL for device: ${DEVICE_ID}...`);
    const streamInfo = await getCameraRTSPUrl(DEVICE_ID, accessToken);

    console.log('RTSP URL obtained.');
    console.log('\nStarting continuous recording (press Ctrl-C to stop)...\n');

    await recordingLoop(streamInfo.url);

  } catch (error) {
    console.error('Fatal error:', error.message);
    process.exit(1);
  }
}

main();
