FROM node:22-alpine

# Install ffmpeg
RUN apk add --no-cache ffmpeg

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

# Run as non-root user for security
RUN addgroup -g 1001 -S appgroup && \
    adduser -u 1001 -S appuser -G appgroup && \
    chown -R appuser:appgroup /app

USER appuser

# Start the application
CMD ["node", "index.js"]

