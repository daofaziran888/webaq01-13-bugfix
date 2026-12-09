import { createRouter, createWebHistory } from 'vue-router'

// 页面级按需加载：进入某个模块页才拉取对应 chunk
const Overview = () => import('@/views/Overview.vue')
const WorkbenchView = () => import('@/views/WorkbenchView.vue')

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'overview', component: Overview },
    { path: '/:moduleKey', name: 'module', component: WorkbenchView, props: true },
  ],
})

export default router
