// JPEG 原字节嵌入 A4，等比居中，不再次压缩或拉伸。
const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
async function appendJpegPage(doc, base64) {
  const image = await doc.embedJpg(base64);
  const scale = Math.min(A4_WIDTH / image.width, A4_HEIGHT / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  const page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
  page.drawImage(image, { x: (A4_WIDTH - width) / 2, y: (A4_HEIGHT - height) / 2, width, height });
}
module.exports = { appendJpegPage };
