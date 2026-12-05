/**
 * アイコン／ファビコンの配布用アセット生成
 *   npm run icons:build   （= node scripts/build_icons.mjs）
 *
 * 入力（リポジトリ直下・Git 管理下）:
 *   - `kiki-mimi icon.svg` … 元アートワーク（500x500 のベクター＋埋め込みラスタ）
 *   - `favicon.ico`        … 16/24/32/48/64/128/256 の 7 サイズ入り ICO
 * 出力（public/ 配下・Pages がそのまま配信）:
 *   - public/favicon.ico            … 上記 ICO のコピー（ブラウザ用）
 *   - public/apple-touch-icon.png   … 180x180（iOS。透過は背景色で埋める）
 *   - public/img/icon-32.png        … 32x32
 *   - public/img/icon-192.png       … 192x192（Android / manifest）
 *   - public/img/icon-512.png       … 512x512（Android / manifest）
 *   - public/img/icon-maskable-512.png … 512x512（maskable。セーフゾーン確保のため内側に縮小）
 */
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const SVG_SRC = 'kiki-mimi icon.svg';
const ICO_SRC = 'favicon.ico';
// public/index.html の bg-surface と同色（透過部分の埋め色・maskable の背景）
const BACKGROUND = '#18120D';

const OUTPUTS = [
  { file: 'public/apple-touch-icon.png', size: 180, flatten: true },
  { file: 'public/img/icon-32.png', size: 32, flatten: false },
  { file: 'public/img/icon-192.png', size: 192, flatten: false },
  { file: 'public/img/icon-512.png', size: 512, flatten: false },
  // maskable は外周 10% が切り取られるため、内側 80% に収める
  { file: 'public/img/icon-maskable-512.png', size: 512, padding: 0.1, background: BACKGROUND },
];

async function render(svgPath, { size, flatten = false, padding = 0, background = null }) {
  const inner = Math.round(size * (1 - padding * 2));
  let image = sharp(svgPath, { density: 384 }).resize(inner, inner, {
    fit: 'contain',
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  });
  image = await image.png().toBuffer();
  const canvas = sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: background
        ? sharpColor(background)
        : { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });
  return canvas
    .composite([{ input: image, gravity: 'center' }])
    .flatten(flatten ? { background: sharpColor(BACKGROUND) } : false)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

function sharpColor(hex) {
  const value = hex.replace('#', '');
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
    alpha: 1,
  };
}

async function main() {
  await stat(SVG_SRC).catch(() => {
    throw new Error(`元アートワークが見つかりません: ${SVG_SRC}`);
  });

  await mkdir('public/img', { recursive: true });

  for (const output of OUTPUTS) {
    const buffer = await render(SVG_SRC, output);
    await sharp(buffer).toFile(output.file);
    const { width, height } = await sharp(output.file).metadata();
    console.log(`wrote ${output.file} (${width}x${height}, ${buffer.length} bytes)`);
  }

  // ICO は sharp で生成できないため、用意されたマルチサイズ ICO をそのまま配置
  await copyFile(ICO_SRC, path.join('public', 'favicon.ico'));
  const ico = await stat('public/favicon.ico');
  console.log(`wrote public/favicon.ico (${ico.size} bytes)`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
