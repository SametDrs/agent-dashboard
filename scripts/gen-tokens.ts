// Writes ui/src/theme/tokens.css from ui/src/theme/tokens.ts. Run with `npm run tokens`.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokensCss } from '../ui/src/theme/tokens';

const out = fileURLToPath(new URL('../ui/src/theme/tokens.css', import.meta.url));
writeFileSync(out, tokensCss(), 'utf8');
console.log(`wrote ${out}`);
