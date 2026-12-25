import { useEffect } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
import { AppearanceProvider } from './appearance';
import { HistoryTrail } from './back';
import { BackgroundProvider } from './background/tasks';
import { PageError } from './components/PageError';
import { ToastProvider } from './components/Toast';
import { ConnectionProvider } from './connection';
import { AttentionProvider } from './health/attention';
import { HealthPage } from './health/HealthPage';
import { watchHeldEnter } from './keys';
import { LanguageProvider } from './language-provider';
import { Pages } from './pages/Pages';
import { PluginPage } from './pages/PluginPage';
import { PagesProvider } from './pages/registry';
import { PluginsProvider } from './plugins/list';
import { Market } from './plugins/Market';
import { PluginDetail, PluginsHome } from './plugins/PluginDetail';
import { PluginTree } from './plugins/PluginTree';
import type { AdminClient } from './protocol/admin-client';
import type { SessionClient } from './protocol/session-client';
import { paths, routes } from './routes';
import { ArchivePage } from './sessions/ArchivePage';
import { SessionActionsProvider } from './sessions/actions';
import { MineProvider } from './sessions/mine';
import { RoomsPage } from './sessions/RoomsPage';
import { SessionList } from './sessions/SessionList';
import { WorkspaceActionsProvider } from './sessions/workspaces';
import { SettingsDirectory, SettingsHome, SettingsSection } from './settings/SettingsArea';
import { Shell, usePhone } from './shell/Shell';
import { NewSession, SessionRoute } from './workbench/Workbench';

export function App({ session, admin }: { session: SessionClient; admin: AdminClient }) {
  // 在捕获阶段装在文档上：先于元素上各处自己的按键处理，整个界面一条规则
  useEffect(watchHeldEnter, []);
  return (
    <PageError>
      <ConnectionProvider session={session} admin={admin}>
        <LanguageProvider>
          <PluginsProvider>
            <ToastProvider>
              <SessionActionsProvider>
                <PagesProvider>
                  <AttentionProvider>
                    <MineProvider>
                      <WorkspaceActionsProvider>
                        <BackgroundProvider>
                          <AppearanceProvider>
                            <HistoryTrail>
                              <Routes>
                                <Route element={<Shell />}>
                                  <Route
                                    element={
                                      <>
                                        <SessionList />
                                        <Outlet />
                                      </>
                                    }
                                  >
                                    <Route path={routes.home} element={<NewSession />} />
                                    <Route path={routes.newSession} element={<NewSessionOnPhone />} />
                                    <Route path={routes.session} element={<SessionRoute />} />
                                    <Route path={routes.sessionTab} element={<SessionRoute />} />
                                    <Route path={routes.sessionPanel} element={<SessionRoute />} />
                                    <Route path={routes.rooms} element={<RoomsPage />} />
                                    <Route path={routes.archive} element={<ArchivePage />} />
                                  </Route>
                                  <Route path={routes.pages} element={<Pages />} />
                                  <Route path={routes.page} element={<PluginPage />} />
                                  <Route path={routes.health} element={<HealthPage />} />
                                  <Route path={routes.healthLogs} element={<HealthPage />} />
                                  <Route
                                    element={
                                      <>
                                        <PluginTree />
                                        <Outlet />
                                      </>
                                    }
                                  >
                                    <Route path={routes.plugins} element={<PluginsHome />} />
                                    <Route path={routes.market} element={<Market />} />
                                    <Route path={routes.plugin} element={<PluginDetail />} />
                                  </Route>
                                  <Route
                                    element={
                                      <>
                                        <SettingsDirectory />
                                        <Outlet />
                                      </>
                                    }
                                  >
                                    <Route path={routes.settings} element={<SettingsHome />} />
                                    <Route path={routes.settingsSection} element={<SettingsSection />} />
                                    <Route path={routes.settingsPage} element={<SettingsSection />} />
                                  </Route>
                                  <Route path="*" element={<Navigate to={paths.home} replace />} />
                                </Route>
                              </Routes>
                            </HistoryTrail>
                          </AppearanceProvider>
                        </BackgroundProvider>
                      </WorkspaceActionsProvider>
                    </MineProvider>
                  </AttentionProvider>
                </PagesProvider>
              </SessionActionsProvider>
            </ToastProvider>
          </PluginsProvider>
        </LanguageProvider>
      </ConnectionProvider>
    </PageError>
  );
}

/** 手机上新会话是第一层之后的第二层；桌面上首页就是新会话，查询串（建在哪个工作区）跟过去 */
function NewSessionOnPhone() {
  const { search } = useLocation();
  return usePhone() ? <NewSession /> : <Navigate to={paths.home + search} replace />;
}
