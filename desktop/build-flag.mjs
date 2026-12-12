// 是否为对外发布的安装包。打包脚本（scripts/protect-sources.mjs）会在生成安装包用的副本里把它改成 true；
// 直接从源码运行时是 false，desktop/security.mjs 里的自保护检查不生效。
export const RELEASE_BUILD = false;
