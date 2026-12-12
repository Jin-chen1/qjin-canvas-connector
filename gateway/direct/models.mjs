export class ModelMenuError extends Error {
  constructor(message, status = 502, code = "invalid_models") {
    super(message);
    this.name = "ModelMenuError";
    this.status = status;
    this.code = code;
  }
}

const ids = { "9": "doubao-work-auto", "seed-lite-7b": "doubao-work-lite", "5": "doubao-work-pro" };
const efforts = { 3: "low", 4: "medium", 5: "high" };

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function entryList(menu) {
  return Array.isArray(menu?.entry_list) ? menu.entry_list : [];
}

function looksLikeModelItems(items) {
  return Array.isArray(items) && items.some(item => typeof item?.model_item_key === "string" && item.model_item_key);
}

function describeEntry(entry) {
  const key = typeof entry?.action_bar_key === "string" && entry.action_bar_key ? entry.action_bar_key : "?";
  const conf = isObject(entry?.active_switch_conf) ? entry.active_switch_conf : null;
  if (!conf) return `${key}(无active_switch_conf)`;
  const bits = [];
  if (Object.prototype.hasOwnProperty.call(conf, "menu_conf")) {
    const list = conf.menu_conf?.item_list;
    bits.push(Array.isArray(list) ? `menu_conf.item_list=${list.length}` : "有menu_conf");
  } else {
    bits.push("无menu_conf");
  }
  if (Object.prototype.hasOwnProperty.call(conf, "menu_conf_v2")) {
    const v2 = isObject(conf.menu_conf_v2) ? conf.menu_conf_v2 : null;
    if (!v2) {
      bits.push("有menu_conf_v2");
    } else {
      const modes = v2.mode_list?.item_list;
      const models = v2.model_list?.item_list;
      if (Array.isArray(modes)) bits.push(`mode_list=${modes.length}`);
      else bits.push("无mode_list");
      if (Array.isArray(models)) bits.push(`model_list=${models.length}`);
      else bits.push("无model_list");
    }
  } else {
    bits.push("无menu_conf_v2");
  }
  return `${key}(${bits.join(",")})`;
}

function firstFlag(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

export function describeModelMenu(menu) {
  if (!isObject(menu)) return "（菜单不是对象）";
  const entries = entryList(menu);
  const actionKeys = unique(entries.map(entry => entry?.action_bar_key));
  const thinking = entries.find(entry => entry?.action_bar_key === "coco_deep_thinking");
  const confs = entries.map(entry => entry?.active_switch_conf).filter(isObject);
  const v2Flag = firstFlag(
    thinking?.active_switch_conf?.use_menu_conf_v2,
    ...confs.map(conf => conf.use_menu_conf_v2),
  );
  const listFlag = firstFlag(
    thinking?.active_switch_conf?.menu_conf_v2?.use_mode_model_list,
    ...confs.map(conf => conf.menu_conf_v2?.use_mode_model_list),
  );
  const entryDetails = entries.slice(0, 6).map(describeEntry);
  const parts = [
    `顶层键：${Object.keys(menu).join(",") || "无"}`,
    `条目 ${entries.length} 个${actionKeys.length ? `：${actionKeys.join(",")}` : ""}`,
    thinking ? "含 coco_deep_thinking" : "无 coco_deep_thinking",
    `use_menu_conf_v2=${v2Flag === undefined ? "未见" : String(Boolean(v2Flag))}`,
    `use_mode_model_list=${listFlag === undefined ? "未见" : String(Boolean(listFlag))}`,
  ];
  if (entryDetails.length) parts.push(`分条：${entryDetails.join("；")}`);
  return `（${parts.join("；")}）`;
}

function entryConfs(menu) {
  const entries = entryList(menu);
  const preferred = [];
  const rest = [];
  for (const entry of entries) {
    if (!isObject(entry?.active_switch_conf)) continue;
    if (entry.action_bar_key === "coco_deep_thinking") preferred.push(entry.active_switch_conf);
    else rest.push(entry.active_switch_conf);
  }
  return [...preferred, ...rest];
}

function pickMode(modes) {
  if (!Array.isArray(modes)) return null;
  return modes.find(mode => mode?.default_conversation_mode === "office" && Array.isArray(mode?.model_list?.item_list) && mode.model_list.item_list.length)
    || modes.find(mode => Array.isArray(mode?.model_list?.item_list) && mode.model_list.item_list.length)
    || null;
}

function synthesizeMode(itemList, conf) {
  const fromMode = pickMode(conf?.menu_conf_v2?.mode_list?.item_list);
  const agentSource = fromMode?.agent_mode ?? itemList.find(item => Number.isInteger(item?.agent_mode))?.agent_mode ?? 1;
  const modeId = fromMode?.mode_id != null && String(fromMode.mode_id) ? String(fromMode.mode_id) : "office";
  return {
    mode_id: modeId,
    agent_mode: agentSource,
    default_conversation_mode: fromMode?.default_conversation_mode || "office",
    model_list: { item_list: itemList },
  };
}

function knownListsFromConf(conf) {
  const found = [];
  const fromModes = pickMode(conf?.menu_conf_v2?.mode_list?.item_list);
  if (fromModes) found.push({ kind: "mode", raw: fromModes, conf });
  if (looksLikeModelItems(conf?.menu_conf_v2?.model_list?.item_list)) {
    found.push({ kind: "v2-model-list", raw: synthesizeMode(conf.menu_conf_v2.model_list.item_list, conf), conf });
  }
  if (looksLikeModelItems(conf?.menu_conf?.item_list)) {
    found.push({ kind: "v1-item-list", raw: synthesizeMode(conf.menu_conf.item_list, conf), conf });
  }
  return found;
}

function walkModelItemLists(node, confHint, out, seen) {
  if (!node || typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    if (looksLikeModelItems(node)) out.push({ items: node, conf: confHint });
    for (const item of node) walkModelItemLists(item, confHint, out, seen);
    return;
  }
  const nextConf = isObject(node.active_switch_conf) ? node.active_switch_conf : confHint;
  for (const value of Object.values(node)) walkModelItemLists(value, nextConf, out, seen);
}

function findRawMode(menu) {
  for (const conf of entryConfs(menu)) {
    const known = knownListsFromConf(conf);
    if (known.length) return known[0].raw;
  }

  const deep = [];
  const seen = new Set();
  for (const entry of entryList(menu)) {
    const confHint = isObject(entry?.active_switch_conf) ? entry.active_switch_conf : null;
    walkModelItemLists(entry, confHint, deep, seen);
  }
  for (const hit of deep) {
    if (!looksLikeModelItems(hit.items)) continue;
    // Prefer lists that are not already empty shell checks; synthesize a mode.
    return synthesizeMode(hit.items, hit.conf);
  }
  return null;
}

function parseItem(item) {
  if (!isObject(item)) return null;
  const itemId = Number.isInteger(item.item_id) ? item.item_id : Number(item.item_id);
  if (!Number.isInteger(itemId) || itemId < 0) return null;
  if (typeof item.model_item_key !== "string" || !item.model_item_key) return null;
  if (typeof item.name !== "string" || !item.name) return null;
  if (!isObject(item.model_extra_params)) return null;
  const reasoning = item.reasoning_effort_config;
  if (!isObject(reasoning) || !Number.isInteger(reasoning.default_level)) return null;
  if (!Array.isArray(reasoning.option_list) || reasoning.option_list.length < 1) return null;
  if (!reasoning.option_list.every(option => isObject(option) && Number.isInteger(option.level) && typeof option.name === "string")) return null;
  if (item.subscribe_config !== undefined) {
    if (!isObject(item.subscribe_config)) return null;
    if (item.subscribe_config.need_upgrade !== undefined && typeof item.subscribe_config.need_upgrade !== "boolean") return null;
  }
  return {
    ...item,
    item_id: itemId,
    reasoning_effort_config: reasoning,
  };
}

function parseMode(raw) {
  if (!isObject(raw)) return null;
  const modeId = raw.mode_id != null && String(raw.mode_id) ? String(raw.mode_id) : "";
  if (!modeId) return null;
  if (!Number.isInteger(raw.agent_mode)) return null;
  if (typeof raw.default_conversation_mode !== "string") return null;
  const items = raw.model_list?.item_list;
  if (!Array.isArray(items) || !items.length) return null;
  const parsedItems = items.map(parseItem);
  const valid = parsedItems.filter(Boolean);
  if (!valid.length) return null;
  return {
    mode_id: modeId,
    agent_mode: raw.agent_mode,
    default_conversation_mode: raw.default_conversation_mode,
    model_list: { item_list: valid },
    skippedInvalid: valid.length !== items.length,
  };
}

export function parseModels(menu) {
  const raw = findRawMode(menu);
  if (!raw) throw new ModelMenuError(`豆包工作模型菜单格式发生变化。${describeModelMenu(menu)}`, 502, "invalid_models");
  const mode = parseMode(raw);
  if (!mode) throw new ModelMenuError(`豆包工作模型配置无效：未找到可用的模型项。${describeModelMenu(menu)}`, 502, "invalid_models");
  const catalog = new Map();
  for (const item of mode.model_list.item_list) {
    if (item.subscribe_config?.need_upgrade) continue;
    const id = ids[item.model_item_key] || `doubao-work-${encodeURIComponent(item.model_item_key)}`;
    const { option_list: options, default_level: defaultLevel } = item.reasoning_effort_config;
    const levels = Object.fromEntries(
      options.filter(option => efforts[option.level]).map(option => [efforts[option.level], option.level])
    );
    const defaultEffort = efforts[defaultLevel];
    if (!options.some(option => option.level === defaultLevel) || catalog.has(id)) {
      throw new ModelMenuError("豆包模型的默认强度或标识无效。", 502, "invalid_models");
    }
    const context = item.model_extra_params.total_window_size === undefined ? 0 : Number(item.model_extra_params.total_window_size);
    if (!Number.isSafeInteger(context) || context < 0) throw new ModelMenuError("豆包返回的模型上下文容量无效。", 502, "invalid_models");
    catalog.set(id, { ...item, id, modeId: mode.mode_id, agentMode: mode.agent_mode, levels, defaultEffort, defaultLevel, context });
  }
  if (!catalog.size) throw new ModelMenuError("当前账号没有可用的豆包工作模型。", 403, "models_unavailable");
  return catalog;
}
