import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
const { getSkillsForAgent, installSkill } = require('../skills');

const router = Router();

function resolveWorkdir(raw: unknown, user?: any): string {
  const workdir = typeof raw === 'string' ? raw.trim() : '';
  if (!workdir || !path.isAbsolute(workdir)) return '';

  let resolved: string;
  try {
    if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory()) return '';
    resolved = fs.realpathSync(workdir);
  } catch (_e) {
    return '';
  }

  if (user && user.role !== 'admin' && user.homeDir) {
    const home = path.resolve(user.homeDir);
    if (resolved !== home && !resolved.startsWith(home + path.sep)) return '';
  }

  return resolved;
}

router.get('/:agentType', async (req: Request, res: Response) => {
  try {
    const { agentType } = req.params;
    const workdir = resolveWorkdir(req.query.workdir, req.user);
    const skills = getSkillsForAgent(agentType, workdir);
    res.json({ skills, count: skills.length });
  } catch (error: any) {
    console.error('获取 Skills 失败:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/install', async (req: Request, res: Response) => {
  try {
    const { agentType, source, scope } = req.body;

    if (!agentType || !source) {
      return res.status(400).json({ error: '缺少必要参数: agentType, source' });
    }

    const result = await installSkill(agentType, source, { scope });
    const workdir = resolveWorkdir(req.body.workdir ?? req.query.workdir, req.user);
    const skills = getSkillsForAgent(agentType, workdir);

    res.json({
      success: true,
      message: `成功安装: ${source}`,
      skills
    });
  } catch (error: any) {
    console.error('安装 Skill 失败:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
