# Panel de venta y códigos de los profesores IA. Sin dependencias de npm.
# Se despliega en Cloud Run, en el proyecto de Nova School (nova-school-f4f9c).
FROM node:24-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production
USER node
CMD ["node", "server.js"]
