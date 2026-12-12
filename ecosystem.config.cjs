// pm2 config for the live stock site on the VPS.
//   pm2 startOrRestart ecosystem.config.cjs && pm2 save
// The server binds to 127.0.0.1 only; view it through an SSH tunnel (-L 5180:127.0.0.1:5180).
module.exports = {
    apps: [
        {
            name: 'sunaar-stock-site',
            script: 'server.mjs',
            cwd: __dirname,
            env: {
                NODE_ENV: 'production',
                STOCK_ENV_FILE: '/opt/sunaar-erp/backend/.env',
                STOCK_PORT: '5180',
                STOCK_USERS_FILE: '/etc/nginx/.htpasswd-stock',
            },
            max_memory_restart: '700M',
            restart_delay: 5000,
            time: true,
        },
    ],
};
