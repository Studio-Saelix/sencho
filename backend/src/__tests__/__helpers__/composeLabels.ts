import path from 'path';

/** The labels Compose v2 writes on a container of `project` started from the Compose file in `folder`. */
export function composeLabels(project: string, folder: string, service?: string): Record<string, string> {
  return {
    'com.docker.compose.project': project,
    ...(service ? { 'com.docker.compose.service': service } : {}),
    'com.docker.compose.project.working_dir': folder,
    'com.docker.compose.project.config_files': path.join(folder, 'compose.yaml'),
    'com.docker.compose.version': '5.5.0',
  };
}

/** The labels of a container a stack started from its own folder. */
export function stackLabels(stack: string, service?: string, project = stack): Record<string, string> {
  return composeLabels(project, path.join(process.env.COMPOSE_DIR as string, stack), service);
}
