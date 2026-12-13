<script setup lang="ts">
import { useData } from 'vitepress'

// page.commit 由 config 的 transformPageData 在构建时填入
const { page } = useData()
</script>

<template>
  <p v-if="page.commit" class="page-commit">
    最近改动：{{ page.commit.date }}，提交 <a :href="page.commit.url" target="_blank" rel="noreferrer">{{ page.commit.short }}</a>
  </p>
</template>

<style>
.page-commit {
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.page-commit a {
  font-family: var(--vp-font-family-mono);
  color: inherit;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.page-commit a:hover {
  color: var(--vp-c-brand-1);
}
</style>
