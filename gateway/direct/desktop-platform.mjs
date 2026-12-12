export function desktopUserAgent(platform, chromiumVersion='147.0.0.0') {
 const version=/^\d+(?:\.\d+)+$/.test(chromiumVersion)?chromiumVersion:'147.0.0.0'
 const os=platform==='win32'?'Windows NT 10.0; Win64; x64':'Macintosh; Intel Mac OS X 10_15_7'
 return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
}
