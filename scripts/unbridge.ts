import path from 'node:path';
import { uninstallBridge } from '../server/src/bridge/statusline';
import { paths } from '../server/src/paths';

const { statuslinePs1, dataDir } = paths();
console.log(await uninstallBridge(statuslinePs1, path.join(dataDir, 'statusline.ps1.bak')));
