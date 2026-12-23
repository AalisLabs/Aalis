import mermaid from 'mermaid';

// 画图的框架里跑的脚本，单独打包：把 Mermaid 交给外面的 Mermaid.tsx
Object.assign(window, { mermaid });
