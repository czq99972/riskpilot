/** 前端入口：加载页面样式，将应用挂载到根节点。 */

import { createRoot } from 'react-dom/client';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
