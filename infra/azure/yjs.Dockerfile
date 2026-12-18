FROM public.ecr.aws/docker/library/node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
WORKDIR /app
ENV NODE_ENV=production
COPY index.js package.json schema.sql ./
COPY policies/ ./policies/
COPY migrations/ ./migrations/
COPY node_modules/ ./node_modules/
USER node
EXPOSE 1234
CMD ["node", "index.js"]
