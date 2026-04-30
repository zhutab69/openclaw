import { NextResponse } from "next/server";
import { clearConfigCache } from "@/lib/config-cache";

/**
 * 清除配置缓存 API
 * 用于强制刷新 agent 配置信息
 */
export async function POST() {
  try {
    clearConfigCache();
    return NextResponse.json({ 
      success: true, 
      message: "Config cache cleared successfully" 
    });
  } catch (err: any) {
    return NextResponse.json({ 
      success: false, 
      error: err.message 
    }, { status: 500 });
  }
}

export async function GET() {
  return POST();
}
