import { be32, bytes, le32 } from './file-heads.js';

const padding = Array<number>(24).fill(0);
export const BMP = Buffer.from(bytes('BM', le32(58), le32(0), le32(54), le32(40), padding));
export const AVI = Buffer.from(bytes('RIFF', le32(4096), 'AVI LIST', padding));
export const WAV = Buffer.from(bytes('RIFF', le32(0), 'WAVEfmt ', padding));
export const MP4 = Buffer.from(bytes(be32(24), 'ftypisom', padding));
