import DefaultTheme from 'vitepress/theme';
import type { Theme } from 'vitepress';
import ReleaseDownload from './components/ReleaseDownload.vue';
import './custom.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    // Markdown 中直接可用的全局组件
    app.component('ReleaseDownload', ReleaseDownload);
  },
} satisfies Theme;
