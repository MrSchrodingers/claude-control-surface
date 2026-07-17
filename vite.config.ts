import { defineConfig } from 'vite';

// Pin the dev and preview ports to the ones on the control server's CORS allowlist. strictPort
// makes Vite fail loudly if the port is taken instead of silently moving to another port, which
// would land on a non-allowlisted origin and get every request 403'd by the control server.
export default defineConfig({
  server: { port: 5174, strictPort: true },
  preview: { port: 4173, strictPort: true },
});
