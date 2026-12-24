import { defineConfig } from 'vitepress';

/**
 * ForgeX 官网配置。
 *
 * 注意：仓库页面部署在 https://fuermocai.github.io/forgex/，
 * 因此 base 必须是 '/forgex/'，否则静态资源会 404。
 */
export default defineConfig({
  lang: 'zh-CN',
  title: 'ForgeX',
  description: '开源 Coding & DevOps Agent：可控运行时、任务 Harness 与原生执行能力',

  base: '/forgex/',
  cleanUrls: true,
  lastUpdated: true,
  // 深色终端风格是本站的唯一主题：强制深色，不暴露切换开关
  appearance: 'force-dark',

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/forgex/logo.svg' }],
    ['meta', { name: 'theme-color', content: '#0b0f12' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:title', content: 'ForgeX · Open Source Coding Agent' }],
    ['meta', {
      property: 'og:description',
      content: '可控运行时、任务 Harness、安全隔离与后台任务，构建可交付代码的 Agent Runtime。',
    }],
  ],

  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'ForgeX',

    nav: [
      { text: '指南', link: '/guide/' },
      { text: 'CLI', link: '/cli/' },
      { text: '架构', link: '/architecture/' },
      { text: '源码精读', link: '/study/' },
      { text: '安全', link: '/security/' },
      { text: '开发者', link: '/developer/' },
      { text: '更新日志', link: '/changelog/' },
      { text: '下载', link: '/desktop/' },
    ],

    sidebar: [
      {
        text: '开始使用',
        items: [
          { text: '安装与快速开始', link: '/guide/' },
          { text: 'CLI 与 TUI', link: '/cli/' },
        ],
      },
      {
        text: '设计',
        items: [
          { text: '架构总览', link: '/architecture/' },
          { text: '安全模型', link: '/security/' },
        ],
      },
      {
        text: '源码精读',
        items: [
          { text: '课程总纲', link: '/study/' },
          { text: '源码索引', link: '/study/roadmap' },
        ],
      },
      {
        text: '全局与入口（01–04）',
        collapsed: true,
        items: [
          { text: '01 · 架构与模块边界', link: '/study/day01-architecture' },
          { text: '02 · Agent Loop', link: '/study/day02-agent-loop' },
          { text: '03 · Model Provider', link: '/study/day03-model-provider' },
          { text: '04 · SDK', link: '/study/day04-sdk' },
        ],
      },
      {
        text: '执行与工具（05–09）',
        collapsed: true,
        items: [
          { text: '05 · Tool Registry', link: '/study/day05-tool-registry' },
          { text: '06 · Tool Execution', link: '/study/day06-tool-execution' },
          { text: '07 · 拦截与校验链路', link: '/study/day07-hooks' },
          { text: '08 · Skills', link: '/study/day08-skills' },
          { text: '09 · MCP', link: '/study/day09-mcp' },
        ],
      },
      {
        text: '任务与并发（10–13）',
        collapsed: true,
        items: [
          { text: '10 · SubAgent', link: '/study/day10-subagent' },
          { text: '11 · Task System', link: '/study/day11-task-system' },
          { text: '12 · Background Tasks', link: '/study/day12-background-tasks' },
          { text: '13 · Session', link: '/study/day13-session' },
        ],
      },
      {
        text: '上下文与治理（14–17）',
        collapsed: true,
        items: [
          { text: '14 · Context Compact', link: '/study/day14-context-compact' },
          { text: '15 · Memory', link: '/study/day15-memory' },
          { text: '16 · Token Budget', link: '/study/day16-token-budget' },
          { text: '17 · Permission', link: '/study/day17-permission' },
        ],
      },
      {
        text: '隔离、恢复与评测（18–20）',
        collapsed: true,
        items: [
          { text: '18 · Sandbox 与 Worktree', link: '/study/day18-sandbox-worktree' },
          { text: '19 · Error Recovery', link: '/study/day19-error-recovery' },
          { text: '20 · Benchmark', link: '/study/day20-benchmark' },
        ],
      },
      {
        text: '更多',
        items: [
          { text: '桌面端（预览）', link: '/desktop/' },
          { text: '开发者指南', link: '/developer/' },
          { text: '更新日志', link: '/changelog/' },
        ],
      },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/fuermocai/forgex' },
    ],

    search: {
      provider: 'local',
    },

    outline: { level: [2, 3], label: '本页目录' },

    docFooter: {
      prev: '上一页',
      next: '下一页',
    },

    lastUpdatedText: '最后更新',
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '目录',
    darkModeSwitchLabel: '主题',

    footer: {
      message: 'Released under the MIT License. 终端演示为示意内容，并非实际运行记录。',
      copyright: 'Copyright © ForgeX Contributors',
    },
  },
});
