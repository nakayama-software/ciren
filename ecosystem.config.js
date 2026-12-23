// NOTE: the frontend has no pm2 app on purpose. Vite's dev server (what
// `ciren-frontend` used to run via node_modules/vite/bin/vite.js) is not
// hardened for the public internet — no auth, verbose errors, an HMR
// websocket — and was reachable on port 5173/5174 directly from the
// internet. Caddy (see Caddyfile) already serves the production build as
// static files from `frontend/dist`. Before each deploy, build it:
//   cd frontend && npm run build
module.exports = {
  apps: [
    {
      name: 'ciren-backend',
      script: 'backend/src/index.js',
      cwd: './',

      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '300M',

      env: {
        NODE_ENV: 'production',
      },

      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: 'logs/ciren-error.log',
      out_file: 'logs/ciren-out.log',
      merge_logs: true,
    },
  ],
}
