import Link from "next/link";
import { FileQuestion, Home } from "lucide-react";

export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-zinc-800/80 bg-white/80 dark:bg-zinc-900/80 p-6 sm:p-8 text-center shadow-lg space-y-5">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-500/10 text-blue-600 dark:text-blue-400">
          <FileQuestion className="h-6 w-6" />
        </div>
        <div className="space-y-2">
          <h1 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
            페이지를 찾을 수 없습니다
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            요청하신 페이지가 삭제되었거나 주소가 올바르지 않습니다.
          </p>
        </div>
        <div className="flex items-center justify-center pt-1">
          <Link
            href="/"
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl bg-blue-600 px-5 text-sm font-medium text-white shadow hover:bg-blue-700 active:bg-blue-800 transition-colors"
          >
            <Home className="h-4 w-4" />
            홈으로 돌아가기
          </Link>
        </div>
      </div>
    </div>
  );
}
