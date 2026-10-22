FROM node:22.23.4-alpine

# Install ffmpeg and tini (proper init for signal handling)
RUN apk add --no-cache ffmpeg tini

# Create app directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy application code
COPY index.js ./

# Create recordings directory
RUN mkdir -p /app/recordings

# Set default environment variables
ENV NODE_ENV=production
ENV OUTPUT_DIR=/app/recordings
ENV SEGMENT_DURATION_SECONDS=3600
ENV DELETE_AFTER_UPLOAD=true
ENV S3_RETENTION_DAYS=365

# Run as non-root user for security
RUN addgroup -g 1001 -S appgroup && \
    adduser -u 1001 -S appuser -G appgroup && \
    chown -R appuser:appgroup /app

USER appuser

# Use SIGTERM for graceful shutdown (default for docker stop)
STOPSIGNAL SIGTERM

# Use tini as init to properly forward signals to Node.js
ENTRYPOINT ["/sbin/tini", "--"]

# Start the application
CMD ["node", "index.js"]
