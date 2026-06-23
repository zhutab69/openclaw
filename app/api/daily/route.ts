// app/api/daily/route.ts
import { NextResponse } from 'next/server';
import { getDailyReport } from '@/lib/daily';

export async function GET() {
  try {
    const { items, date } = getDailyReport();
    return NextResponse.json({ items, date });
  } catch (error) {
    console.error('Failed to get daily items:', error);
    return NextResponse.json({ items: [], date: new Date().toISOString().split('T')[0] }, { status: 500 });
  }
}
