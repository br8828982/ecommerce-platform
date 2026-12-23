import { createApp } from './src/app.js';
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const server = createApp();
server.listen(port, host, () => console.log(JSON.stringify({ level: 'info', msg: 'listening', host, port })));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
