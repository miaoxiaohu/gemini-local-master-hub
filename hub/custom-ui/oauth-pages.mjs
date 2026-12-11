/**
 * Custom light-themed OAuth 2.1 callback transition page.
 * Isolated from hub/oauth2.mjs to minimize upstream merge conflicts.
 */
export function sendCustomOAuthRedirect(res, { destStr, isErr, redirectHost, escapeHtml }) {
  const titleTxt = isErr ? "已拒绝授权，正在返回客户端…" : "✅ 授权已批准，正在返回客户端…";
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
  });
  res.end(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0;url=${escapeHtml(destStr)}">
<title>${escapeHtml(titleTxt)}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; background: linear-gradient(135deg, #f4f5f7 0%, #eaedf7 100%); color: #32325d; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
  .card { width: 100%; max-width: 420px; background: #fff; border: 1px solid #e9ecef; border-radius: 12px; padding: 28px; text-align: center; box-shadow: 0 0 2rem 0 rgba(136,152,170,.18); }
  h1 { margin: 0 0 10px; font-size: 18px; color: #32325d; }
  p { margin: 0 0 18px; font-size: 13px; color: #525f7f; line-height: 1.5; }
  a.btn { display: inline-block; padding: 10px 18px; border-radius: 8px; background: #5e72e4; color: #fff; text-decoration: none; font-size: 14px; font-weight: 600; box-shadow: 0 4px 6px rgba(50,50,93,.11); }
  a.btn:hover { background: #4d61d8; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(titleTxt)}</h1>
    <p>正在跳转回 ${escapeHtml(redirectHost)} 完成回调，请稍候。</p>
    <a class="btn" href="${escapeHtml(destStr)}">如未自动跳转，请点击此处继续</a>
  </div>
</body>
</html>`);
}
