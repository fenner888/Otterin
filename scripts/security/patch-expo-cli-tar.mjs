import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const requireFromExpo = createRequire(require.resolve('expo/package.json'));
const cliRoot = dirname(requireFromExpo.resolve('@expo/cli/package.json'));
const npmUtils = join(cliRoot, 'build', 'src', 'utils', 'npm.js');

// SDK 54 still pipes into tar 7's writable extractor. tar 8 takes an input iterable.
const oldExtractor = `    const transformStream = new (_stream()).PassThrough();
    transformStream.on('data', (chunk)=>{
        hash.update(chunk);
    });
    await pipeline(stream, transformStream, (0, _tar().extract)({
        cwd,
        filter,
        onentry: (0, _createFileTransform.createEntryResolver)(name),
        strip: strip ?? 1
    }, fileList));`;
const newExtractor = `    async function* checksumInput() {
        for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
            hash.update(chunk);
            yield chunk;
        }
    }
    try {
        await (0, _tar().extract)({
            input: checksumInput(),
            cwd,
            filter,
            onEntry: (0, _createFileTransform.createEntryResolver)(name),
            strip: strip ?? 1
        }, fileList);
        // tar can stop at the end marker before consuming the whole archive.
        for await (const chunk of stream) {
            hash.update(chunk);
        }
    } finally {
        stream.destroy();
    }`;

const source = readFileSync(npmUtils, 'utf8');
if (!source.includes(newExtractor)) {
  if (source.split(oldExtractor).length !== 2) {
    throw new Error('Cannot apply the tar 8 patch: Expo CLI template extraction has changed.');
  }
  writeFileSync(npmUtils, source.replace(oldExtractor, newExtractor));
}
