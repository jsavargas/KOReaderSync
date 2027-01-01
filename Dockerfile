FROM node:24-alpine

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

# Copy application code
COPY index.js ./

# Ensure data directory exists (can be mounted over)
RUN mkdir -p /app/data

# Run as non-root user
USER node

EXPOSE 8081

CMD ["node", "index.js"]
