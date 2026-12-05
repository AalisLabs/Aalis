// 关系图页的入口：经宿主的助手握手，把界面挂到 <main> 上
import { connect } from '/frames/_base/frame.js';
import { mount } from './view.js';

await mount(await connect(), document.querySelector('main'));
