FROM oven/bun:1

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY docs ./docs

ENV RUDDER2API_HOST=0.0.0.0 \
    RUDDER2API_PORT=18620

EXPOSE 18620
VOLUME ["/app/data"]

CMD ["bun", "src/server.js"]
