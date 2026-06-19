FROM node:20

WORKDIR /app

COPY package.json ./
RUN npm install

COPY server.js ./

ENV PORT=3001
ENV DATA_DIR=/data

EXPOSE 3001

CMD ["node", "server.js"]
