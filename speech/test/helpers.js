import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'speech-test-'));
