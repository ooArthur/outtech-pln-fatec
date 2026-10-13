import { FileSources } from 'librechat-data-provider';
import type { RefreshableFile } from '~/hooks/Files/useFreshFileUrl';
import ImagePreview from './ImagePreview';
import RemoveFile from './RemoveFile';

const Image = ({
  imageBase64,
  url,
  onDelete,
  progress = 1,
  source = FileSources.local,
  file,
}: {
  imageBase64?: string;
  url?: string;
  onDelete: () => void;
  progress: number; // between 0 and 1
  source?: FileSources;
  /** Stored file identity, so an expired signed URL can be re-issued. */
  file?: RefreshableFile | null;
}) => {
  return (
    <div className="group relative inline-block text-sm text-text-secondary">
      <div className="relative overflow-hidden rounded-2xl border border-border-medium">
        <ImagePreview
          source={source}
          imageBase64={imageBase64}
          url={url}
          progress={progress}
          file={file}
        />
      </div>
      <RemoveFile onRemove={onDelete} />
    </div>
  );
};

export default Image;
