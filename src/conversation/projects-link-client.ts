/**
 * The 프로젝트 link of the app bar, one script for every page that has the bar: the dashboard, the settings page, the
 * conversation pages and the project pages. It adds to the page's own `APP_BAR_NAV`.
 *
 * A String.raw literal with no `${…}` and no backticks, so it reaches the browser byte for byte.
 */
export const PROJECTS_LINK_JS = String.raw`
// 프로젝트 is an experiment a person turns on: its link joins the list once /auth/me says they did (projects), and
// nobody else sees it.
var PROJECTS_LINK = { id: 'projects', label: '프로젝트', href: '/dashboard/projects', icon: 'target', title: '지침과 메모리를 함께 쓰는 작업을 프로젝트로 묶습니다' };
function listProjects(on) {
  APP_BAR_NAV = APP_BAR_NAV.filter(function (l) { return l.id !== 'projects'; }).concat(on ? [PROJECTS_LINK] : []);
}
`;
