FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
VOLUME /app/data
EXPOSE 3000
CMD ["bun", "src/index.ts"]
