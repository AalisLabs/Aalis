<script setup lang="ts">
import { useData } from 'vitepress'

const { theme } = useData()
</script>

<template>
  <p class="page-footer" v-html="theme.footer.message" />
</template>

<style>
.page-footer {
  margin: 32px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.page-footer a {
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}
.page-footer a:hover {
  color: var(--vp-c-brand-1);
}
</style>
