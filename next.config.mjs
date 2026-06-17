import { execSync } from "child_process";

/** @type {import('next').NextConfig} */
const nextConfig = {
  // 部署模型：standalone（启动脚本运行 .next/standalone/server.js + post-build 拷贝静态资源）
  // 上游默认未开启，合并后必须保留，否则不生成 server.js
  output: "standalone",
  env: {
    NEXT_PUBLIC_DASHBOARD_VERSION: (() => {
      try {
        return execSync("git log -1 --format=%cd --date=format:%y.%m%d", { encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    })(),
  },
};

export default nextConfig;
