import { copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const pdfjsBuildDirectory = dirname(require.resolve('pdfjs-dist'));
const sourceDirectory = resolve(pdfjsBuildDirectory, '../standard_fonts');
const destinationDirectory = resolve(process.cwd(), 'public/pdfjs-standard-fonts');

mkdirSync(dirname(destinationDirectory), { recursive: true });
cpSync(sourceDirectory, destinationDirectory, { recursive: true });

const licenseDirectory = resolve(process.cwd(), 'public/licenses');
const licenseFiles = [
  ['@mssio/qpdf-wasm/LICENSE', 'LICENSE-qpdf-wasm.txt'],
  ['@mssio/qpdf-wasm/THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES-qpdf-wasm.md'],
  ['pdfjs-dist/LICENSE', 'LICENSE-pdfjs-dist.txt'],
  ['react/LICENSE', 'LICENSE-react.txt'],
  ['react-dom/LICENSE', 'LICENSE-react-dom.txt'],
  ['scheduler/LICENSE', 'LICENSE-scheduler.txt'],
];

mkdirSync(licenseDirectory, { recursive: true });
for (const [source, destination] of licenseFiles) {
  copyFileSync(
    resolve(process.cwd(), 'node_modules', source),
    resolve(licenseDirectory, destination),
  );
}
