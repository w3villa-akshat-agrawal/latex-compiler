FROM node:20-bookworm-slim

WORKDIR /app

# Install only the LaTeX packages needed by the resume
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        texlive-latex-base \
        texlive-latex-recommended \
        texlive-latex-extra \
        texlive-fonts-recommended \
        && rm -rf /var/lib/apt/lists/*

# Copy package files first for Docker layer caching
COPY package*.json ./

RUN npm install --omit=dev

# Copy application
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "server.js"]