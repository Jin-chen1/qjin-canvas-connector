// 豆包工作无限画布图片任务的参数和结果整理，不访问网络。
// 数值取自豆包工作公开前端脚本：画布类型 10 为文生图，生成类型 1 为新建，节点类型和素材类型 1 为图片。
import { officialVideoUrl } from '../src/official-video.mjs';

const LOW_QUALITY = /thumb|preview|watermark/i;
const ORIGINAL = /download|ori|original|raw/i;
const URI_KEY = /^(?:asset_key|uri|image_key|key)$/;

// 图片节点的显示尺寸只决定画布上的大小，实际出图尺寸由 image_param 决定。按比例给一个长边 1024 的框。
export function imageFrame(ratio) {
  const [w, h] = String(ratio || '1:1').split(':').map(Number);
  const value = w > 0 && h > 0 ? w / h : 1;
  return value >= 1
    ? { width: 1024, height: Math.round(1024 / value) }
    : { width: Math.round(1024 * value), height: 1024 };
}

export function imageNode(itemId, ratio) {
  return {
    id: itemId, type: 1, title: '图片', frame_id: '',
    transform: { x: 0, y: 0, ...imageFrame(ratio), rotation: 0, z_index: 0 },
    status: 1, version: 0, created_by: 1, ext: {},
    asset: { asset_key: '', asset_short_url: '', type: 1, status: 0, ext: {} },
  };
}

// attachments 每项是 { attachment_type: 1, image: { uri, width, height } }。
export function imageOperation({ prompt, model, ratio, resolution, transparent }, attachments = []) {
  const operation = { canvas_type: 10, generate_type: 1, use_model: model, prompt, original_prompt: prompt };
  if (attachments.length) operation.attachments = attachments;
  if (ratio || resolution) operation.image_param = {};
  if (ratio) operation.image_param.ratio = ratio;
  if (resolution) operation.image_param.resolution = resolution;
  if (transparent) operation.extras = { transparent_mode: 'enable' };
  return operation;
}

// 出图后图片地址放在素材的哪个字段还没有实测过。只在素材本身和它的 image_info 里找：
// 带地址的字段里优先下载地址和原图，缩略图、预览图不作结果；没有地址时给出素材标识，由调用方换取地址。
export function imageSourceFromAsset(asset) {
  const urls = [];
  const uris = [];
  // 只看当前层的字符串；depth 大于 0 时再看一层嵌套对象。任务信息里可能带参考图的地址，跳过。
  const take = (scope, prefix, depth) => {
    for (const [key, value] of Object.entries(scope)) {
      if (/^(?:gen_task_info|ext|extras)$/i.test(key)) continue;
      const field = prefix + key;
      if (typeof value === 'string') {
        const text = value.trim();
        if (!text) continue;
        if (/^https?:/i.test(text)) {
          if (/url$/i.test(key)) urls.push({ field, value: text });
        } else if (URI_KEY.test(key)) {
          uris.push({ field, value: text });
        }
      } else if (depth > 0 && value && typeof value === 'object' && !Array.isArray(value)) {
        take(value, field + '.', depth - 1);
      }
    }
  };
  take(asset?.image_info || {}, 'image_info.', 1);
  take(asset || {}, '', 0);
  const candidates = urls
    .map((item) => ({ field: item.field, url: officialVideoUrl(item.value) }))
    .filter((item) => item.url && !LOW_QUALITY.test(item.field));
  const best = candidates.find((item) => ORIGINAL.test(item.field)) || candidates[0];
  if (best) return { url: best.url, field: best.field };
  return uris.length ? { uri: uris[0].value, field: uris[0].field } : null;
}

export function imageSuffix(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '');
  if (b.length >= 12) {
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return '.png';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b.toString('ascii', 8, 12) === 'WEBP') return '.webp';
    if (b.toString('ascii', 4, 8) === 'ftyp') {
      const brand = b.toString('ascii', 8, 12);
      if (/^(avif|avis)$/.test(brand)) return '.avif';
      if (/^(heic|heix|hevc|mif1|msf1)$/.test(brand)) return '.heic';
    }
  }
  if (b.length >= 3) {
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
    if (b.toString('ascii', 0, 3) === 'GIF') return '.gif';
  }
  return '';
}

// 汇报素材里有哪些字段名，不带回字段内容。
export function assetFieldNames(asset) {
  const own = Object.keys(asset || {});
  const info = asset?.image_info && typeof asset.image_info === 'object' ? Object.keys(asset.image_info).map((key) => 'image_info.' + key) : [];
  return [...own, ...info].slice(0, 40).join('、');
}
