import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { z } from 'zod';

export default defineConfig(({ mode }) => {
  const result = z
    .object({
      WEB_PORT: z.coerce.number().int().min(1024).max(65535).default(5173),
      API_PORT: z.coerce.number().int().min(1024).max(65535).default(3100),
    })
    .safeParse({ ...loadEnv(mode, '../..', ''), ...process.env });
  if (!result.success) throw new Error('Invalid WEB_PORT or API_PORT');
  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: result.data.WEB_PORT,
      strictPort: true,
      proxy: {
        '/health': { target: `http://127.0.0.1:${result.data.API_PORT}` },
      },
    },
  };
});
