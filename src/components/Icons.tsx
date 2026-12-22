import type { SVGProps } from 'react';

const base = (p: SVGProps<SVGSVGElement>) => ({
  width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, ...p,
});

type P = SVGProps<SVGSVGElement>;
export const Anchor = (p: P) => (<svg {...base(p)}><circle cx="12" cy="5" r="2.5" /><path d="M12 7.5V21M7 11h10M4.5 14.5a7.5 7.5 0 0 0 15 0" /></svg>);
export const SplitRight = (p: P) => (<svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M12 4v16" /></svg>);
export const SplitDown = (p: P) => (<svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 12h18" /></svg>);
export const Maximize = (p: P) => (<svg {...base(p)}><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>);
export const Minimize = (p: P) => (<svg {...base(p)}><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></svg>);
export const Close = (p: P) => (<svg {...base(p)}><path d="M18 6 6 18M6 6l12 12" /></svg>);
export const Plus = (p: P) => (<svg {...base(p)}><path d="M12 5v14M5 12h14" /></svg>);
export const Search = (p: P) => (<svg {...base(p)}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>);
export const Send = (p: P) => (<svg {...base(p)}><path d="M5 12h14M13 6l6 6-6 6" /></svg>);
export const Sidebar = (p: P) => (<svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>);
export const Doc = (p: P) => (<svg {...base(p)}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></svg>);
export const Chat = (p: P) => (<svg {...base(p)}><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" /></svg>);
export const Branch = (p: P) => (<svg {...base(p)}><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="12" r="2" /><path d="M6 7v10M6 12h6a4 4 0 0 0 4-4V8" /></svg>);
export const Check = (p: P) => (<svg {...base(p)}><path d="m5 12 5 5L20 7" /></svg>);
export const Download = (p: P) => (<svg {...base(p)}><path d="M12 4v12M6 11l6 6 6-6M5 20h14" /></svg>);
export const Copy = (p: P) => (<svg {...base(p)}><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>);
export const Cpu = (p: P) => (<svg {...base(p)}><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></svg>);
export const Bolt = (p: P) => (<svg {...base(p)}><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg>);
export const Telescope = (p: P) => (<svg {...base(p)}><path d="m10 14-6 7M14 14l6 7M12 14v7" /><path d="m3 9 14-6 2 5-14 6z" /></svg>);
export const Tabs = (p: P) => (<svg {...base(p)}><path d="M4 8h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1ZM3 4h8m4 0h6" /></svg>);
export const Grid = (p: P) => (<svg {...base(p)}><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 3v18m0-9h9"/></svg>);
export const Folder = (p: P) => (<svg {...base(p)}><path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18"/></svg>);
export const Memory = (p: P) => (<svg {...base(p)}><ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 4 16 4 16 0v-13M4 12c0 4 16 4 16 0"/></svg>);

export const ArrowUp = (p: P) => (<svg {...base(p)}><path d="M12 20V4m-7 7 7-7 7 7"/></svg>);
export const Terminal = (p: P) => (<svg {...base(p)}><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M12 15h5"/></svg>);
export const Globe = (p: P) => (<svg {...base(p)}><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>);
export const Clock = (p: P) => (<svg {...base(p)}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>);
export const Monitor = (p: P) => (<svg {...base(p)}><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>);
export const Ring = (p: P) => (<svg {...base(p)}><circle cx="12" cy="12" r="7.5" strokeWidth={2.6}/></svg>);
export const Lock = (p: P) => (<svg {...base(p)}><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>);
export const Back = (p: P) => (<svg {...base(p)}><path d="M5 12h14M5 12l5-5M5 12l5 5"/></svg>);
