import path from 'node:path';
import { runUnbridge } from '../src/bridge/statusline';
import { defaultDataDir, paths } from '../src/paths';

const { statuslinePs1 } = paths();
const dataDir = defaultDataDir();
const { code, message } = await runUnbridge(statuslinePs1, path.join(dataDir, 'statusline.ps1.bak'));
if (code === 0) console.log(message);
else console.error(message);
process.exitCode = code;
