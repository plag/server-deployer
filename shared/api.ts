export const slug = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

export type Progress = {
  status:
    | 'accepted'
    | 'validating'
    | 'preparing'
    | 'uploading'
    | 'processing'
    | 'retrying'
    | 'awaiting_confirmation';
  attempt?: number;
  progress?: number;
  message?: string;
  confirmation?: 'code' | 'push';
};

export type Published = {
  version?: number;
  urls: { dev?: Record<string, string>; production?: Record<string, string> };
  test_group_url?: string;
};

export type Result = { app_id: number; duration_sec: number } & (
  ({ status: 'success' } & Published) | { status: 'failed'; error: string }
);

export type Status = Progress | Result;
