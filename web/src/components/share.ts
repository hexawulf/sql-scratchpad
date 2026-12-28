/** Everything about shared links and exercises, loaded on demand: most visits never need it. */
export { default as ShareModal } from './ShareModal.vue';
export { default as SharedQueryModal } from './SharedQueryModal.vue';
export { default as ExerciseBar } from './ExerciseBar.vue';
export { ShareLinkError, readShareFragment } from '../utils/share-link';
export {
  hasWebCrypto,
  fingerprintResult,
  judgeExerciseResult,
  type ExerciseVerdict,
} from '../utils/exercise-check';
