import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { createApiHandler } from './server/api.mjs';

export default defineConfig(({ mode }) => {
  const staticDemo = mode === 'demo';
  const env = { ...process.env, ...loadEnv(mode, process.cwd(), '') };
  const api = createApiHandler({ env });
  const middleware = async (req, res, next) => {
    try { if (!(await api(req, res))) next(); }
    catch { if (!res.headersSent) { res.statusCode = 500; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ error: '本機服務暫時無法完成請求。' })); } }
  };
  return {
    base: './',
    define: { __STATIC_DEMO__: JSON.stringify(staticDemo) },
    plugins: [react(), ...(!staticDemo ? [{ name: 'yishu-local-api', configureServer(s) { s.middlewares.use(middleware); }, configurePreviewServer(s) { s.middlewares.use(middleware); } }] : [])],
    server: { host: '127.0.0.1', port: 5173, strictPort: true },
    preview: { host: '127.0.0.1', port: 4173 },
    build: { chunkSizeWarningLimit: 900 }
  };
});
