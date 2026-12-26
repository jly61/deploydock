import { defineConfig } from 'prisma/config';
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url:
      process.env.M003_MIGRATION_URL ??
      'postgresql://unused@127.0.0.1:1/unused',
  },
});
