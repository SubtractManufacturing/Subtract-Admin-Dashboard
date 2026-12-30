# Build stage
FROM node:22-slim AS builder

# Install build dependencies
RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files (prepare script must exist before npm ci runs prepare)
COPY package*.json ./
COPY scripts/prepare-husky.mjs ./scripts/prepare-husky.mjs
COPY scripts/patch-remix-router.mjs ./scripts/patch-remix-router.mjs

# Install all dependencies (including dev dependencies for build)
RUN npm ci && \
    npm cache clean --force

# Copy application code
COPY . .

# Clean any existing build artifacts and build fresh
RUN rm -rf build && npm run build

# Production stage
FROM node:22-slim AS production

# Install dumb-init for proper signal handling and Chromium for Puppeteer
RUN apt-get update && apt-get install -y \
    dumb-init \
    chromium \
    chromium-sandbox \
    fonts-liberation \
    libnss3 \
    libatk-bridge2.0-0 \
    libdrm2 \
    libxkbcommon0 \
    libgbm1 \
    libasound2 \
    ca-certificates \
    fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN groupadd -g 1001 nodejs && \
    useradd -m -u 1001 -g nodejs nodejs

# Set working directory
WORKDIR /app

# Copy package files (prepare script must exist before npm ci runs prepare)
COPY package*.json ./
COPY scripts/prepare-husky.mjs ./scripts/prepare-husky.mjs
COPY scripts/patch-remix-router.mjs ./scripts/patch-remix-router.mjs

# Install production dependencies only
RUN npm ci --omit=dev && \
    npm cache clean --force

# Copy built application from builder stage
COPY --from=builder --chown=nodejs:nodejs /app/build ./build
COPY --from=builder --chown=nodejs:nodejs /app/public ./public

# This image has no tsx or scripts/, so run the bundled permission check instead
RUN npm pkg set "scripts.db:verify-permissions=node build/verify-permissions.js"

# Copy database schema and config files from builder stage
COPY --from=builder --chown=nodejs:nodejs /app/app/lib/db ./app/lib/db
COPY --from=builder --chown=nodejs:nodejs /app/app/lib/env.server.ts ./app/lib/env.server.ts
COPY --from=builder --chown=nodejs:nodejs /app/drizzle.config.ts ./drizzle.config.ts

# Copy migration files for runtime execution
COPY --from=builder --chown=nodejs:nodejs /app/drizzle ./drizzle

# Copy compiled worker for background job processing
COPY --from=builder --chown=nodejs:nodejs /app/build/worker.js ./build/worker.js
COPY --from=builder --chown=nodejs:nodejs /app/build/worker.js.map ./build/worker.js.map

# Copy entrypoint and healthcheck scripts
COPY --chown=nodejs:nodejs start.sh ./
COPY --chown=nodejs:nodejs scripts/healthcheck.mjs ./scripts/healthcheck.mjs
RUN chmod +x start.sh

# Switch to non-root user
USER nodejs

# Expose port (can be overridden with PORT env variable)
EXPOSE 3000

# Worker health endpoint (CONTAINER_ROLE=worker, or hybrid containers)
EXPOSE 3001

# Set environment to production
ENV NODE_ENV=production

# Configure Puppeteer to use system Chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Health check: role-aware (see scripts/healthcheck.mjs). Web probes PORT,
# worker probes WORKER_HEALTH_PORT. Longer start period covers pg-boss boot.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/healthcheck.mjs"]

# Start the application with signal handling
ENTRYPOINT ["dumb-init", "--"]
CMD ["./start.sh"]
