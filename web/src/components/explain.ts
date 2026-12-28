/** Everything about Explain plans, loaded on demand. */
export { default as PlanPanel } from './PlanPanel.vue';
export { classifyForExplain } from '../utils/explain-prefix';
export { describeStatement } from '../utils/explain-describe';
export { describedPlan, parseMariaDbPlan, type ParsedPlan } from '../utils/explain-plan';
