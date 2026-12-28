FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node server.js ./
RUN mkdir uploads && chown node:node uploads
USER node
EXPOSE 3000
CMD ["npm", "start"]
