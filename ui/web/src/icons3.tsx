import type { ReactNode, SVGProps } from "react";

type P = SVGProps<SVGSVGElement>;
function S({ children, ...p }: P & { children: ReactNode }) {
  return (
    <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...p}>
      {children}
    </svg>
  );
}

export const IMenu = (p: P) => <S {...p}><line x1="4" y1="6" x2="20" y2="6" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="18" x2="20" y2="18" /></S>;
export const ISidebar = (p: P) => <S {...p}><rect x="3" y="4" width="18" height="16" rx="2.5" /><line x1="9" y1="4" x2="9" y2="20" /></S>;
export const IHome = (p: P) => <S {...p}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5" /></S>;
export const ITeam = (p: P) => <S {...p}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 19.5c0-3.2 2.9-5.5 6.5-5.5s6.5 2.3 6.5 5.5" /><circle cx="17" cy="9" r="2.5" /><path d="M18 14.5c2 .5 3.5 2.2 3.5 4.5" /></S>;
export const ITarget = (p: P) => <S {...p}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1.5" fill="currentColor" /></S>;
export const IWorkflow = (p: P) => <S {...p}><rect x="3" y="4" width="6" height="6" rx="1.5" /><rect x="15" y="4" width="6" height="6" rx="1.5" /><rect x="9" y="14" width="6" height="6" rx="1.5" /><path d="M9 7h6M18 10v2a2 2 0 0 1-2 2h-1M6 10v2a2 2 0 0 0 2 2h1" /></S>;
export const IVerify = (p: P) => <S {...p}><path d="M12 3l7.5 3.5V12c0 4.8-3.2 8-7.5 9.5C7.7 20 4.5 16.8 4.5 12V6.5L12 3z" /><path d="M8.5 12.5l2.3 2.3 4.7-4.8" /></S>;
export const IAssets = (p: P) => <S {...p}><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="M21 15l-4.5-4.5L7 20" /></S>;
export const ISettings = (p: P) => <S {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></S>;
export const IChat = (p: P) => <S {...p}><path d="M21 12a8 8 0 0 1-8 8H5l-2 2v-4a8 8 0 1 1 18-6z" /></S>;
export const ITrash = (p: P) => <S {...p}><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></S>;
export const IClose = (p: P) => <S {...p}><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></S>;
export const IPlus = (p: P) => <S {...p}><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></S>;
export const IPersonExec = (p: P) => <S {...p}><circle cx="12" cy="7.5" r="3.5" /><path d="M5 19.5c0-3.6 3.1-6 7-6s7 2.4 7 6" /></S>;
export const IPersonReview = (p: P) => <S {...p}><circle cx="10" cy="7.5" r="3.3" /><path d="M3.5 19.5c0-3.4 2.9-5.8 6.5-5.8 1.4 0 2.7.3 3.8.9" /><path d="M18 11.5l3.5 1.4v3c0 2.2-1.4 3.7-3.5 4.4-2.1-.7-3.5-2.2-3.5-4.4v-3l3.5-1.4z" /></S>;
export const ISend = (p: P) => <S {...p}><path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4 20-7z" /></S>;
export const IRefresh = (p: P) => <S {...p}><path d="M20 11a8 8 0 0 0-14.6-4.2L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.6 4.2L20 16" /><path d="M20 20v-4h-4" /></S>;
export const ICheck = (p: P) => <S {...p}><path d="M5 12.5 9.5 17 19 7.5" /></S>;
export const IAlert = (p: P) => <S {...p}><path d="M12 4 3 20h18L12 4Z" /><path d="M12 10v4M12 17h.01" /></S>;
export const ILock = (p: P) => <S {...p}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></S>;
export const IStop = (p: P) => <S {...p}><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" stroke="none" /></S>;
export const IPlay = (p: P) => <S {...p}><path d="M7 4.5v15l12-7.5-12-7.5Z" fill="currentColor" stroke="none" /></S>;
export const ISearch = (p: P) => <S {...p}><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></S>;
export const IExternal = (p: P) => <S {...p}><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></S>;
export const IChevronLeft = (p: P) => <S {...p}><path d="m15 6-6 6 6 6" /></S>;
export const IChevronRight = (p: P) => <S {...p}><path d="m9 6 6 6-6 6" /></S>;
export const ISpark = (p: P) => <S {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" /></S>;
