import path from 'node:path';
import { runUnbridge } from '../server/src/bridge/statusline';
import { paths } from '../server/src/paths';

const { statuslinePs1, dataDir } = paths();
const { code, message } = await runUnbridge(statuslinePs1, path.join(dataDir, 'statusline.ps1.bak'));
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;
