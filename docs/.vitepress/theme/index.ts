import DefaultTheme from 'vitepress/theme'
import { h } from 'vue'
import PageCommit from './PageCommit.vue'
import PageFooter from './PageFooter.vue'
import Wordmark from './Wordmark.vue'
import './custom.css'

// 用主题插槽把顶栏站名替换成定制字标（紫 A + 金点）。
// 配合 config.themeConfig.siteTitle = false 隐藏默认文本，避免重复。
// 文档页正文之前放「最近改动」一行，之后放页脚那一段：带侧栏的页不显示默认的页脚。
export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'nav-bar-title-before': () => h(Wordmark),
      'doc-before': () => h(PageCommit),
      'doc-after': () => h(PageFooter),
    })
  },
}
