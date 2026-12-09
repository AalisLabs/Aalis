import { readStored, writeStored } from '../storage';

// 回复的「原始 JSON」（经结构化输出时模型交出的信封）默认展不展开：存本浏览器，在设置的「外观」里改

const KEY = 'rawJson';

export const rawJsonOpen = (): boolean => readStored(KEY) === true;

export const setRawJsonOpen = (open: boolean): void => writeStored(KEY, open);
