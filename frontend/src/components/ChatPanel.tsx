import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import Message from './Message'
import QuoteReply from './QuoteReply'
import SubtaskPanel from './SubtaskPanel'
import WorkflowPanel from './WorkflowPanel'
import WorkflowEditor from './WorkflowEditor'
// import GoalStatusBar from './GoalStatusBar' // 隐藏：目标监控功能暂不完善，后期再考虑
import { useToast } from './Toast'
import { useNotification } from '../hooks/useNotification'
import { API_BASE, getWebSocketUrl } from '../config'
import { Blocks, FileText, Sparkles, Palette, Zap, Brain, Gauge, Paperclip } from 'lucide-react'
import ComponentLibPanel from './ComponentLibPanel'
import PromptTemplatePanel from './PromptTemplatePanel'
import DesignSystemPanel from './DesignSystemPanel'
import CodeBeautifyModal from './CodeBeautifyModal'
import ScheduleModal from './ScheduleModal'

// ---- 类型定义 ----

interface ChatMessage {
  type: string
  content?: any
  time?: number
  attachments?: Attachment[]
  quote?: QuoteReply | null
  toolCount?: number
  replace?: boolean
  metadata?: Record<string, any>
  [key: string]: any
}

interface Attachment {
  type: string
  name: string
  url: string
  size: number
}

interface QuoteReply {
  role: string
  content: string
  timestamp: number
}

interface OptionItem {
  id: string
  name: string
}

type SubtaskStatus = 'pending' | 'running' | 'done' | 'error'

interface SubtaskData {
  id: string
  description: string
  complexity: string
  status: SubtaskStatus
  result?: string
  error?: string
  messages?: ChatMessage[]
  createdAt?: number
  [key: string]: any
}

interface SubtaskCountInfo {
  total: number
  running: number
  completed: number
  showPanel: boolean
}

interface ChatPanelProps {
  sessionId: string
  agentType?: string
  workdir?: string
  options?: {
    mode?: string
    model?: string
    effort?: string
    [key: string]: any
  }
  onOptionsChange?: (options: { mode: string; model: string; effort: string }) => void
  onWorkingChange?: (working: boolean) => void
  onStartingChange?: (starting: boolean) => void
  onSessionLoaded?: () => void
  onSubtaskCountChange?: (info: SubtaskCountInfo) => void
  onSubtaskPanelClose?: () => void
  externalShowPanel?: boolean
  isWorking?: boolean
  isStarting?: boolean
  isRestoringMemory?: boolean
}

interface ContextUsage {
  inputTokens: number
  contextWindow: number
  percentage: number
}

interface WsMessage {
  type: string
  content?: any
  subtask_id?: string
  conversationId?: string
  status?: string
  error?: string
  command?: string
  timestamp?: number
  [key: string]: any
}

interface UploadFileResult {
  url: string
  mimetype: string
  originalName: string
  size: number
}

export default function ChatPanel({
  sessionId,
  agentType = 'claude-code',
  workdir = '',
  options = {},
  onOptionsChange,
  onWorkingChange,
  onStartingChange,
  onSessionLoaded,
  onSubtaskCountChange,
  onSubtaskPanelClose,
  externalShowPanel,
  isWorking = false,
  isStarting = false,
  isRestoringMemory = false
}: ChatPanelProps) {
  const toast = useToast()
  const notification = useNotification()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState(() => {
    try { return localStorage.getItem(`draft_${sessionId}`) || '' } catch { return '' }
  })
  // 立即保存草稿到 localStorage（无防抖，避免切换文件查看器时丢失）
  useEffect(() => {
    try {
      if (input) localStorage.setItem(`draft_${sessionId}`, input)
      else localStorage.removeItem(`draft_${sessionId}`)
    } catch {}
  }, [input, sessionId])
  const clearInput = () => {
    setInput('')
    try { localStorage.removeItem(`draft_${sessionId}`) } catch {}
  }
  const [connected, setConnected] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [statusMessage, setStatusMessage] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [isLoadingSession, setIsLoadingSession] = useState(false)
  const [showComponentLib, setShowComponentLib] = useState(false)

  // 工作流定义跨消息缓冲（Claude Code 流式响应可能将 [WORKFLOW_DEF] 拆分到多条消息）
  const workflowBufferRef = useRef('')

  // 分页状态
  const [hasMore, setHasMore] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [messageOffset, setMessageOffset] = useState(0)
  const PAGE_SIZE = 50

  // Virtual scrolling for messages
  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 120, // Average estimated message height
    overscan: 5, // Render extra items outside viewport for smooth scrolling
    paddingStart: hasMore ? 60 : 0, // Account for load more button height
    scrollPaddingEnd: 20, // Extra padding at the bottom
  })

  // 引用回复状态
  const [quoteReply, setQuoteReply] = useState<QuoteReply | null>(null)

  // 模型和模式选项
  const [modes, setModes] = useState<OptionItem[]>([])
  const [models, setModels] = useState<OptionItem[]>([])
  const [efforts, setEfforts] = useState<OptionItem[]>([])
  const [currentMode, setCurrentMode] = useState(options?.mode || 'auto')
  const [currentModel, setCurrentModel] = useState(options?.model || '')
  const [currentEffort, setCurrentEffort] = useState(options?.effort || 'high')
  const [sendMode, setSendMode] = useState<'normal' | 'split'>('normal')
  const [openPopover, setOpenPopover] = useState<'mode' | 'model' | 'effort' | null>(null)

  // 子任务状态
  const [subtasks, setSubtasks] = useState<SubtaskData[]>([])
  const [showSubtaskPanel, setShowSubtaskPanel] = useState(false)
  const [splitAnalyzing, setSplitAnalyzing] = useState(false)
  const [showTemplatePanel, setShowTemplatePanel] = useState(false)
  const [showDesignSystem, setShowDesignSystem] = useState(false)
  const [activeTab, setActiveTab] = useState<'main' | 'subtasks' | 'workflow' | 'loops'>('main')
  const [viewingSubtaskId, setViewingSubtaskId] = useState<string | null>(null)
  const subtaskScrollRef = useRef<HTMLDivElement>(null)
  const workflowDropdownRef = useRef<HTMLDivElement>(null)
  const loopScrollRef = useRef<HTMLDivElement>(null)

  // 循环状态
  interface LoopMessage {
    type: 'status' | 'iteration' | 'message'
    content: string
    time: number
    iteration?: number
    loopId?: string
  }
  const [loopDefs, setLoopDefs] = useState<any[]>([])
  const [activeLoops, setActiveLoops] = useState<any[]>([])
  const [loopMessages, setLoopMessages] = useState<LoopMessage[]>([])

  // 工作流状态
  interface WorkflowStepRun {
    id: string; name: string; prompt: string; agentType: string; dependsOn: string[];
    status: 'pending' | 'running' | 'done' | 'error' | 'skipped' | 'cancelled';
    result: string | null; error: string | null; messages: any[];
    startedAt: number | null; completedAt: number | null;
  }
  interface WorkflowInstance {
    id: string; defId: string; name: string; description: string;
    steps: WorkflowStepRun[]; status: string;
    startedAt: number | null; completedAt: number | null; createdAt: number;
  }
  interface WorkflowStepDef {
    id: string; name: string; prompt: string; model?: string;
    dependsOn: string[]; timeout: number;
  }
  const [workflows, setWorkflows] = useState<WorkflowInstance[]>([])
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowInstance | null>(null)
  const [showWorkflowEditor, setShowWorkflowEditor] = useState(false)
  const [editingWorkflowDef, setEditingWorkflowDef] = useState<any>(null)
  const [workflowDefs, setWorkflowDefs] = useState<any[]>([])
  const [workflowTemplates, setWorkflowTemplates] = useState<any[]>([])
  const [showWorkflowDropdown, setShowWorkflowDropdown] = useState(false)
  const [schedules, setSchedules] = useState<any[]>([])
  const [showScheduleModal, setShowScheduleModal] = useState(false)
  const [scheduleDef, setScheduleDef] = useState<{ id: string; name: string } | null>(null)

  // 代码美化状态
  const [showBeautifyModal, setShowBeautifyModal] = useState(false)
  const [beautifyCode, setBeautifyCode] = useState('')
  const [beautifyLanguage, setBeautifyLanguage] = useState('')

  // 上下文使用情况（优先从后端恢复，回退到 sessionStorage）
  const [contextUsage, setContextUsage] = useState<ContextUsage>(() => {
    try {
      const cached = sessionStorage.getItem(`contextUsage_${sessionId}`)
      return cached ? JSON.parse(cached) : { inputTokens: 0, contextWindow: 0, percentage: 0 }
    } catch { return { inputTokens: 0, contextWindow: 0, percentage: 0 } }
  })

  // 从后端加载持久化的 contextUsage（跨设备可见）
  useEffect(() => {
    fetch(`${API_BASE}/sessions/${sessionId}`)
      .then(r => r.json())
      .then(data => {
        if (data.contextUsage && data.contextUsage.percentage > 0) {
          setContextUsage(data.contextUsage)
          sessionStorage.setItem(`contextUsage_${sessionId}`, JSON.stringify(data.contextUsage))
        }
      })
      .catch(() => {})
  }, [sessionId])

  // 当 options prop 变化时（切换session），同步更新内部状态
  useEffect(() => {
    if (options?.mode) setCurrentMode(options.mode)
    if (options?.model) setCurrentModel(options.model)
    if (options?.effort) setCurrentEffort(options.effort)
  }, [options?.mode, options?.model, options?.effort])

  const wsRef = useRef<WebSocket | null>(null)
  const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const isNearBottomRef = useRef(true)
  const initialLoadRef = useRef(true)

  // 加载选项
  useEffect(() => {
    loadOptions()
  }, [agentType, workdir])

  useEffect(() => {
    const handler = () => loadOptions()
    window.addEventListener('models-changed', handler)
    return () => window.removeEventListener('models-changed', handler)
  }, [agentType, workdir])

  const loadOptions = async () => {
    try {
      const params = new URLSearchParams({ agentType })
      if (workdir) params.set('workdir', workdir)
      const data = await fetch(`${API_BASE}/options?${params}`).then(r => r.json())
      setModes(data.modes || [])
      setModels(data.models || [])
      setEfforts(data.efforts || [])
    } catch (error) {
      console.error('加载选项失败:', error)
    }
  }

  // 加载循环定义和历史消息
  const loadLoopData = async () => {
    try {
      const token = localStorage.getItem('access_token') || ''
      const headers = token ? { 'Authorization': `Bearer ${token}` } : {}

      // 加载循环定义
      const defData = await fetch(`${API_BASE}/sessions/${sessionId}/loop-defs`, { headers }).then(r => r.json())
      setLoopDefs(defData.defs || [])

      // 加载循环运行历史
      const runData = await fetch(`${API_BASE}/sessions/${sessionId}/loops`, { headers }).then(r => r.json())
      const runs = runData.loops || []
      setActiveLoops(runs)

      // 不再从历史运行中恢复消息（后端不再保存详细的迭代输出）
      // 循环消息只通过 WebSocket 实时接收
    } catch (error) {
      console.error('加载循环数据失败:', error)
    }
  }

  useEffect(() => {
    loadLoopData()
  }, [sessionId])

  // 自动刷新运行中的循环状态
  useEffect(() => {
    const hasRunningLoops = activeLoops.some(l => l.status === 'running')
    if (!hasRunningLoops) return

    const interval = setInterval(() => {
      loadLoopData()
    }, 3000) // 每3秒刷新一次

    return () => clearInterval(interval)
  }, [activeLoops])

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    if (messages.length === 0) return
    // 使用 virtualizer 滚动到最后一条消息
    virtualizer.scrollToIndex(messages.length - 1, {
      align: 'end',
      behavior,
    })
  }

  const checkIfNearBottom = (): boolean => {
    const el = scrollContainerRef.current
    if (!el) return true
    const threshold = 150
    return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
  }

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const onScroll = () => {
      isNearBottomRef.current = checkIfNearBottom()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [sessionId])

  useEffect(() => {
    if (initialLoadRef.current && messages.length > 0) {
      initialLoadRef.current = false
      // 虚拟列表需要时间计算元素高度，延迟滚动
      setTimeout(() => scrollToBottom('auto'), 150)
    } else if (isNearBottomRef.current) {
      scrollToBottom()
    }
  }, [messages])

  useEffect(() => {
    isNearBottomRef.current = true
    initialLoadRef.current = true
    setSubtasks([])
    setShowSubtaskPanel(false)
    setActiveTab('main')
    setViewingSubtaskId(null)
  }, [sessionId])

  // 子任务 tab 自动滚动到底部
  useEffect(() => {
    if (activeTab === 'subtasks' && viewingSubtaskId && subtaskScrollRef.current) {
      const el = subtaskScrollRef.current
      setTimeout(() => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }), 100)
    }
  }, [subtasks, activeTab, viewingSubtaskId])

  // 循环 tab 自动滚动到底部
  useEffect(() => {
    if (activeTab === 'loops' && loopScrollRef.current) {
      const el = loopScrollRef.current
      setTimeout(() => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }), 100)
    }
  }, [loopMessages, activeTab])

  // 通知 App.jsx 子任务数量变化
  useEffect(() => {
    if (onSubtaskCountChange) {
      const running = subtasks.filter(s => s.status === 'running').length
      const total = subtasks.length
      const completed = subtasks.filter(s => s.status === 'done').length
      onSubtaskCountChange({ total, running, completed, showPanel: showSubtaskPanel })
    }
  }, [subtasks, showSubtaskPanel])

  // 外部（头部图标）控制面板显示/隐藏
  useEffect(() => {
    if (externalShowPanel && subtasks.length > 0) {
      setShowSubtaskPanel(true)
      sessionStorage.removeItem(`subtaskClosed_${sessionId}`)
    }
  }, [externalShowPanel])

  // 加载更多历史消息
  const loadMoreMessages = async () => {
    if (loadingMore || !hasMore) return

    setLoadingMore(true)
    try {
      const response = await fetch(`${API_BASE}/sessions/${sessionId}/messages?limit=${PAGE_SIZE}&offset=${messageOffset}`)
      const data = await response.json()

      if (data.messages && data.messages.length > 0) {
        const formattedMessages = data.messages.map((msg: any) => {
          let displayContent
          let displayType = msg.role === 'user' ? 'user' : 'assistant'

          if (msg.role === 'user') {
            displayContent = msg.content
          } else if (typeof msg.content === 'object' && msg.content !== null) {
            displayType = msg.content.type || 'assistant'
            const rawContent = msg.content.content
            if (rawContent === '{}' || rawContent === '' || !rawContent) {
              displayContent = ''
            } else {
              displayContent = rawContent
            }
          } else {
            displayContent = msg.content
          }

          return {
            type: displayType,
            content: displayContent,
            time: msg.time
          }
        })

        // 将新加载的消息添加到列表前面（过滤掉工具调用和空消息）
        const filtered = formattedMessages.filter((msg: ChatMessage) => {
          const content = msg.content
          const contentType = typeof content === 'object' && content !== null ? content.type : null
          if (contentType === 'tool_use' || contentType === 'tool_result') return false
          if (msg.type === 'tool_use' || msg.type === 'tool_result') return false
          if (msg.type === 'token_usage' || msg.type === 'context_usage') return false
          if (contentType === 'token_usage' || contentType === 'context_usage') return false
          if (typeof content === 'string' && (content === '{}' || content.trim() === '')) return false
          if (typeof content === 'object' && (content === null || Object.keys(content).length === 0)) return false
          return true
        })
        setMessages(prev => [...filtered, ...prev])
        setMessageOffset(prev => prev + PAGE_SIZE)

        // 只有返回的消息少于一页才说明没有更多了
        if (data.messages.length < PAGE_SIZE) {
          setHasMore(false)
        }
      } else {
        setHasMore(false)
      }
    } catch (error) {
      console.error('加载更多消息失败:', error)
      toast.error('加载更多消息失败')
    }
    setLoadingMore(false)
  }

  // WebSocket连接
  useEffect(() => {
    // Clear old messages when switching sessions
    setMessages([])

    // 加载历史消息
    const loadHistory = async () => {
      setIsLoadingSession(true)
      try {
        const data = await fetch(`${API_BASE}/sessions/${sessionId}/messages?limit=${PAGE_SIZE}&offset=0`).then(r => r.json())
        if (data.messages && data.messages.length > 0) {
          const formattedMessages = data.messages.map((msg: any) => {
            // 用户消息: msg.content 是字符串
            // 助手消息: msg.content 是 { type: 'text', content: '...' } 等结构
            let displayContent
            let displayType = msg.role === 'user' ? 'user' : 'assistant'

            if (msg.role === 'user') {
              displayContent = msg.content
            } else if (typeof msg.content === 'object' && msg.content !== null) {
              displayType = msg.content.type || 'assistant'
              const rawContent = msg.content.content
              if (rawContent === '{}' || rawContent === '' || !rawContent) {
                displayContent = ''
              } else {
                displayContent = rawContent
              }
            } else {
              displayContent = msg.content
            }

            return {
              type: displayType,
              content: displayContent,
              time: msg.time
            }
          })
          // 过滤掉工具调用历史记录和空消息
          const filteredMessages = formattedMessages.filter((msg: ChatMessage) => {
            const content = msg.content
            const contentType = typeof content === 'object' && content !== null ? content.type : null
            if (contentType === 'tool_use' || contentType === 'tool_result') return false
            if (msg.type === 'tool_use' || msg.type === 'tool_result') return false
            if (typeof content === 'string' && (content === '{}' || content.trim() === '')) return false
            if (typeof content === 'object' && (content === null || Object.keys(content).length === 0)) return false
            return true
          })
          setMessages(filteredMessages)
          setHasMore(data.messages.length >= PAGE_SIZE)
          setMessageOffset(formattedMessages.length)
        } else {
          setMessages([])
          setHasMore(false)
        }
      } catch (error) {
        console.error('加载历史消息失败:', error)
        toast.error('加载历史消息失败')
      } finally {
        setIsLoadingSession(false)
        if (onSessionLoaded) onSessionLoaded()
      }
    }

    loadHistory()

    // 加载子任务状态
    fetch(`${API_BASE}/sessions/${sessionId}/subtasks`)
      .then(r => r.json())
      .then(data => {
        if (data.subtasks && data.subtasks.length > 0) {
          // 向后兼容：确保每个子任务都有 messages 数组
          const restored = data.subtasks.map((s: SubtaskData) => ({
            ...s,
            messages: s.messages || (s.result ? [{ type: 'assistant', content: s.result, time: s.createdAt || Date.now() }] : [])
          }))
          setSubtasks(restored)
          // 如果用户之前关闭过面板，则不自动打开
          const wasClosed = sessionStorage.getItem(`subtaskClosed_${sessionId}`)
          if (!wasClosed) {
            setShowSubtaskPanel(true)
          }
        }
      })
      .catch(() => {})

    // 加载工作流定义、模板和实例
    fetch(`${API_BASE}/sessions/${sessionId}/workflow-defs`)
      .then(r => r.json())
      .then(data => setWorkflowDefs(data.defs || []))
      .catch(() => {})
    fetch(`${API_BASE}/workflow-templates`)
      .then(r => r.json())
      .then(data => setWorkflowTemplates(Array.isArray(data) ? data : []))
      .catch(() => {})
    fetch(`${API_BASE}/sessions/${sessionId}/workflows`)
      .then(r => r.json())
      .then(data => {
        const list = data.workflows || []
        setWorkflows(list)
        const running = list.find((w: WorkflowInstance) => w.status === 'running')
        if (running) setActiveWorkflow(running)
      })
      .catch(() => {})
    fetch(`${API_BASE}/sessions/${sessionId}/workflow-schedules`)
      .then(r => r.json())
      .then(data => setSchedules(data.schedules || []))
      .catch(() => {})

     let reconnectAttempts = 0
     const maxReconnectAttempts = 5
     let reconnectTimeout: ReturnType<typeof setTimeout> | null = null
     let isCleanedUp = false
     let pingInterval: ReturnType<typeof setInterval> | null = null
     let pongTimeout: ReturnType<typeof setTimeout> | null = null
     const PING_INTERVAL = 30000 // 30秒发送一次心跳
     const PONG_TIMEOUT = 60000 // 60秒没收到心跳响应则断开

    const connectWebSocket = () => {
      if (isCleanedUp) return // 已清理，不再创建新连接

      // 先关闭已有连接
      if (wsRef.current) {
        wsRef.current.close()
      }

      const wsUrl = getWebSocketUrl(sessionId)
      setConnecting(true)
      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      // 连接超时：10秒内未建立连接则触发重连
      connectTimeoutRef.current = setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING) {
          console.log('WebSocket连接超时，尝试重连')
          ws.close()
        }
      }, 10000)

       ws.onopen = () => {
         if (connectTimeoutRef.current) clearTimeout(connectTimeoutRef.current)
         setConnected(true)
         setConnecting(false)
         console.log('WebSocket已连接')

         // 显示连接成功提示（在重置重连计数之前检查）
         const wasReconnect = reconnectAttempts > 0
         if (wasReconnect) {
           setStatusMessage('✅ 已重新连接到服务器，正在刷新消息...')
           setTimeout(() => setStatusMessage(''), 3000)
           // 重连后重新加载消息，确保不丢失断线期间的消息
           loadHistory()
         } else {
           // 清除任何之前的状态消息
           setStatusMessage('')
         }

         reconnectAttempts = 0 // 重置重连计数

         // 启动心跳机制
         if (pingInterval) clearInterval(pingInterval)
         if (pongTimeout) clearTimeout(pongTimeout)

         pingInterval = setInterval(() => {
           if (ws.readyState === WebSocket.OPEN) {
             ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }))

             // 设置pong超时
             pongTimeout = setTimeout(() => {
               console.warn('心跳超时，断开连接')
               ws.close()
             }, PONG_TIMEOUT)
           }
         }, PING_INTERVAL)
       }

       ws.onmessage = (event: MessageEvent) => {
         try {
           const msg: WsMessage = JSON.parse(event.data)

           // 处理心跳响应
           if (msg.type === 'pong') {
             if (pongTimeout) clearTimeout(pongTimeout)
             return
           }

           // 子任务消息：不进入主 messages，更新对应子任务
           if (msg.subtask_id) {
             if (msg.type === 'text' || msg.type === 'assistant') {
               setSubtasks(prev => prev.map(s => {
                 if (s.id !== msg.subtask_id) return s
                 const newMsg: ChatMessage = { type: msg.type, content: msg.content || '', time: Date.now() }
                 const updated = [...(s.messages || []), newMsg]
                 return { ...s, messages: updated, result: updated.map(m => m.content).filter(Boolean).join('\n') }
               }))
             } else if (msg.type === 'tool_use' || msg.type === 'tool_result') {
               setSubtasks(prev => prev.map(s => {
                 if (s.id !== msg.subtask_id) return s
                 const newMsg: ChatMessage = { type: msg.type, content: msg.content || '', time: Date.now() }
                 return { ...s, messages: [...(s.messages || []), newMsg] }
               }))
             } else if (msg.type === 'subtask_status') {
               setSubtasks(prev => prev.map(s =>
                 s.id === msg.subtask_id
                   ? { ...s, status: (msg.status || s.status) as SubtaskStatus, error: msg.error || s.error }
                   : s
               ))
             }
             return // 不继续处理主消息流
           }

            // 工作流消息处理
            if (msg.workflow_id) {
              if (msg.type === 'workflow_status') {
                setWorkflows(prev => prev.map(w =>
                  w.id === msg.workflow_id
                    ? { ...w, status: msg.status || w.status }
                    : w
                ))
                setActiveWorkflow(prev => {
                  if (prev && prev.id === msg.workflow_id) {
                    return { ...prev, status: msg.status || prev.status }
                  }
                  return prev
                })
              } else if (msg.type === 'workflow_step_status') {
                const updateStep = (w: WorkflowInstance) => {
                  if (w.id !== msg.workflow_id) return w
                  return {
                    ...w,
                    steps: w.steps.map(s =>
                      s.id === msg.step_id
                        ? { ...s, status: (msg.status || s.status) as any, result: msg.result || s.result, error: msg.error || s.error }
                        : s
                    )
                  }
                }
                setWorkflows(prev => prev.map(updateStep))
                setActiveWorkflow(prev => prev ? updateStep(prev) : null)
              } else if (msg.type === 'workflow_step_message') {
                const updateStepMsg = (w: WorkflowInstance) => {
                  if (w.id !== msg.workflow_id) return w
                  return {
                    ...w,
                    steps: w.steps.map(s => {
                      if (s.id !== msg.step_id) return s
                      const newMsg = { type: msg.content_type || msg.type, content: msg.content || '', time: Date.now() }
                      return { ...s, messages: [...s.messages, newMsg].slice(-100) }
                    })
                  }
                }
                setWorkflows(prev => prev.map(updateStepMsg))
                setActiveWorkflow(prev => prev ? updateStepMsg(prev) : null)
              }
              return
            }

            // 循环消息处理
            if (msg.loop_id) {
              if (msg.type === 'loop_status') {
                // 更新活跃循环列表
                if (msg.run) {
                  setActiveLoops(prev => {
                    const idx = prev.findIndex(l => l.id === msg.run.id)
                    if (idx >= 0) {
                      const updated = [...prev]
                      updated[idx] = msg.run
                      return updated
                    }
                    return [...prev, msg.run]
                  })
                }
                const statusText = msg.status === 'running' ? '🔄 循环执行中' :
                  msg.status === 'completed' ? '✅ 循环已完成' :
                  msg.status === 'paused' ? '⏸️ 循环已暂停' :
                  msg.status === 'error' ? '❌ 循环出错' :
                  msg.status === 'cancelled' ? '⏹️ 循环已取消' : `循环状态: ${msg.status}`

                // 只显示当前循环的状态消息，过滤掉旧循环的消息
                setLoopMessages(prev => {
                  // 只保留当前循环的消息
                  const currentLoopMessages = prev.filter(m => m.loopId === msg.loop_id)
                  const newMessages = [...currentLoopMessages, {
                    type: 'status',
                    content: `${statusText} (迭代 ${msg.run?.currentIteration || 0}/${msg.run?.maxIterations || 0})`,
                    time: Date.now(),
                    loopId: msg.loop_id
                  }]
                  // 只保留最近100条消息
                  return newMessages.slice(-100)
                })
              } else if (msg.type === 'loop_iteration_status') {
                const iterStatus = msg.status === 'running' ? '▶️' :
                  msg.status === 'done' ? '✅' :
                  msg.status === 'error' ? '❌' : '⏸️'

                // 只显示当前循环的迭代状态，过滤掉旧循环的消息
                setLoopMessages(prev => {
                  const currentLoopMessages = prev.filter(m => m.loopId === msg.loop_id)
                  const newMessages = [...currentLoopMessages, {
                    type: 'iteration',
                    content: `${iterStatus} 迭代 ${(msg.iteration_index || 0) + 1} ${msg.status}${msg.error ? ': ' + msg.error : ''}`,
                    time: Date.now(),
                    iteration: msg.iteration_index,
                    loopId: msg.loop_id
                  }]
                  return newMessages.slice(-100)
                })
              } else if (msg.type === 'loop_iteration_message') {
                if (msg.content) {
                  // 只显示当前循环的消息，过滤掉旧循环的消息
                  setLoopMessages(prev => {
                    const currentLoopMessages = prev.filter(m => m.loopId === msg.loop_id)
                    const newMessages = [...currentLoopMessages, {
                      type: 'message',
                      content: `[迭代${(msg.iteration_index || 0) + 1}] ${msg.content}`,
                      time: Date.now(),
                      iteration: msg.iteration_index,
                      loopId: msg.loop_id
                    }]
                    // 只保留最近100条消息
                    return newMessages.slice(-100)
                  })
                }
              }
              return
            }

            // 目标监控消息处理
            if (msg.type === 'goal_status') {
              // GoalStatusBar 组件会通过轮询获取状态，这里不需要额外处理
              return
            }

          // 处理工具调用消息的合并逻辑
          if (msg.type === 'tool_use' || msg.type === 'tool_result') {
            setMessages(prev => {
              // 统计总 tool_use 数量
              let totalToolCalls = 0
              for (const m of prev) {
                if (m.type === 'tool_use') totalToolCalls++
              }
              if (msg.type === 'tool_use') totalToolCalls++

              if (msg.type === 'tool_use') {
                // 从后往前找最近的 tool_use（跳过助手文本和 status 消息）
                let toolSlotIdx = -1
                for (let i = prev.length - 1; i >= 0; i--) {
                  const t = prev[i].type
                  if (t === 'tool_use') {
                    toolSlotIdx = i
                    break
                  }
                  // 遇到用户消息或错误，说明是新响应，没有工具槽
                  if (t === 'user' || t === 'error') {
                    break
                  }
                  // tool_result、status、text 都不打断，继续往前找
                }

                if (toolSlotIdx >= 0) {
                  // 替换已有的工具消息
                  const newMessages = [...prev]
                  newMessages[toolSlotIdx] = { ...msg, toolCount: totalToolCalls, replace: true }
                  return newMessages
                } else {
                  // 新的工具调用，添加
                  return [...prev, { ...msg, toolCount: totalToolCalls, replace: false }]
                }
              } else {
                // tool_result: 不单独显示，直接丢弃
                return prev
              }
            })
          } else {
            // 内部状态消息：不显示在聊天中
            if (msg.type === 'status' && (msg.content === 'task_started' || msg.content === 'task_done')) {
              if (onWorkingChange) {
                onWorkingChange(msg.content === 'task_started')
              }
              if (msg.content === 'task_done') {
                setStatusMessage('已完成')
                setTimeout(() => setStatusMessage(''), 3000)
              }
            } else if (msg.type === 'status' && msg.content === 'agent_starting') {
              if (onStartingChange) {
                onStartingChange(true)
              }
            } else if (msg.type === 'status' && msg.content === 'agent_started') {
              if (onStartingChange) {
                onStartingChange(false)
              }
              const agentNames: Record<string, string> = { 'claude-code': 'Claude', 'opencode': 'OpenCode', 'codex': 'Codex' }
              setStatusMessage(`${agentNames[agentType] || 'Agent'} 已就绪`)
              setTimeout(() => setStatusMessage(''), 3000)
            } else if (msg.type === 'status' && msg.content === 'agent_stopped') {
              if (onWorkingChange) {
                onWorkingChange(false)
              }
              if (onStartingChange) {
                onStartingChange(false)
              }
            } else if (msg.type === 'status' && typeof msg.content === 'string') {
              // 过滤内部状态消息，只显示给用户的状态
              if (msg.content !== 'task_started' && msg.content !== 'task_done' &&
                  msg.content !== 'agent_starting' && msg.content !== 'agent_started' &&
                  msg.content !== 'agent_stopped' && !msg.content.startsWith('__mimo_')) {
                setStatusMessage(msg.content)
              }
            } else if (msg.type === 'error') {
              // 错误：状态栏直接显示（如免费模型用量受限），同时写入聊天记录留痕
              const errText = typeof msg.content === 'string'
                ? msg.content
                : (msg.content ? JSON.stringify(msg.content) : '未知错误')
              setStatusMessage(errText)
              setMessages(prev => [...prev, { type: 'error', content: errText, time: Date.now() }])
            } else if (msg.type === 'token_usage' || msg.type === 'context_usage') {
              // token 用量信息不显示在聊天中，但继续处理后续逻辑更新状态
            } else {
              // 非工具调用消息正常添加
              let displayContent = msg.content || ''
              // assistant 类型消息需要从 content blocks 中提取文本
              if (msg.type === 'assistant' && msg.message?.content && Array.isArray(msg.message.content)) {
                const texts = msg.message.content
                  .filter((c: { type: string; text?: string }) => c.type === 'text' && c.text)
                  .map((c: { text: string }) => c.text)
                if (texts.length > 0) {
                  displayContent = texts.join('\n')
                }
              }

              // 跨消息缓冲检测工作流定义（支持 [WORKFLOW_DEF] 标记和 ```json 代码块两种格式）
              const isTextMsg = (msg.type === 'text' || msg.type === 'assistant') && typeof displayContent === 'string'
              if (isTextMsg) {
                // 追加到缓冲区
                workflowBufferRef.current += displayContent
                const buffer = workflowBufferRef.current

                // 尝试解析工作流定义，返回 [解析结果, 匹配的原始文本]
                const tryParseWorkflow = (text: string): [any | null, string] => {
                  // 格式1: [WORKFLOW_DEF]...[/WORKFLOW_DEF] 标记
                  const markerMatch = text.match(/\[WORKFLOW_DEF\]([\s\S]*?)\[\/WORKFLOW_DEF\]/)
                  if (markerMatch) {
                    try { return [JSON.parse(markerMatch[1].trim()), markerMatch[0]] } catch {}
                  }
                  // 格式2: ```json ... ``` 代码块中包含工作流定义
                  const codeBlockMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/)
                  if (codeBlockMatch) {
                    try {
                      const parsed = JSON.parse(codeBlockMatch[1].trim())
                      if (parsed && parsed.steps && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
                        return [parsed, codeBlockMatch[0]]
                      }
                    } catch {}
                  }
                  return [null, '']
                }

                const [parsedDef, matchedText] = tryParseWorkflow(buffer)
                console.log('[Workflow]', { bufLen: buffer.length, hasOpen: buffer.includes('[WORKFLOW_DEF]'), hasClose: buffer.includes('[/WORKFLOW_DEF]'), parsed: !!parsedDef })
                if (parsedDef) {
                  try {
                    const def = parsedDef
                    // 补充 steps 的 id 和 dependsOn（将步骤名称映射为 id）
                    if (def.steps && Array.isArray(def.steps)) {
                      const nameToId: Record<string, string> = {}
                      def.steps = def.steps.map((s: any, i: number) => {
                        const id = s.id || `step_${Date.now()}_${i}`
                        nameToId[s.name] = id
                        return {
                          id,
                          name: s.name || '',
                          prompt: s.prompt || '',
                          model: s.model || '',
                          timeout: s.timeout || 600,
                          dependsOn: s.dependsOn || [],
                        }
                      })
                      const validIds = new Set(def.steps.map((s: any) => s.id))
                      def.steps = def.steps.map((s: any) => ({
                        ...s,
                        dependsOn: (s.dependsOn || [])
                          .map((dep: string) => nameToId[dep] || dep)
                          .filter((dep: string) => validIds.has(dep)),
                      }))
                    }
                    setEditingWorkflowDef(def)
                    setShowWorkflowEditor(true)
                  } catch (e) {
                    console.error('解析工作流定义失败:', e)
                  }
                  // 从缓冲区移除已匹配的内容
                  workflowBufferRef.current = buffer.replace(matchedText, '').trim()
                  displayContent = workflowBufferRef.current
                  workflowBufferRef.current = ''
                } else if (buffer.includes('[WORKFLOW_DEF]') && !buffer.includes('[/WORKFLOW_DEF]')) {
                  // 标记开始但未结束，继续缓冲，不显示中间内容
                  displayContent = ''
                } else {
                  // 没有标记或标记不完整，正常显示并清空缓冲
                  workflowBufferRef.current = ''
                }
              }
              setMessages(prev => [...prev, { ...msg, content: displayContent, time: msg.time || Date.now() }])
            }
          }

          // 处理对话ID保存
          if (msg.type === 'conversation_id' && msg.conversationId) {
            fetch(`${API_BASE}/sessions/${sessionId}/conversation`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ conversationId: msg.conversationId })
            }).catch(err => console.error('保存对话ID失败:', err))
          }

          // 处理Token统计
          if (msg.type === 'token_usage' && msg.content) {
            fetch(`${API_BASE}/tokens/${sessionId}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ usage: msg.content })
            }).catch(err => console.error('记录Token失败:', err))

            // 更新上下文使用情况（仅 opencode，claude-code 的累计数据不可靠）
            if (msg.content.totalTokens > 0 && msg.content.contextWindow > 0) {
              const percentage = Math.round((msg.content.totalTokens / msg.content.contextWindow) * 100);
              const usage = { inputTokens: msg.content.totalTokens, contextWindow: msg.content.contextWindow, percentage };
              setContextUsage(usage);
              sessionStorage.setItem(`contextUsage_${sessionId}`, JSON.stringify(usage));
              fetch(`${API_BASE}/sessions/${sessionId}/context-usage`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(usage)
              }).catch(() => {})
            }
          }

          // 处理 /context 命令返回的上下文使用信息（claude-code）
          if (msg.type === 'context_usage' && msg.content) {
            const parseTokenStr = (s: any): number => {
              if (typeof s === 'number') return s;
              const m = String(s).match(/([\d.]+)\s*([kKmM]?)/);
              if (!m) return 0;
              const n = parseFloat(m[1]);
              const u = m[2].toUpperCase();
              return u === 'K' ? Math.round(n * 1000) : u === 'M' ? Math.round(n * 1000000) : Math.round(n);
            };
            const used = parseTokenStr(msg.content.usedTokens);
            const total = parseTokenStr(msg.content.totalTokens);
            const usage = { inputTokens: used, contextWindow: total, percentage: msg.content.percentage };
            setContextUsage(usage);
            sessionStorage.setItem(`contextUsage_${sessionId}`, JSON.stringify(usage));
            fetch(`${API_BASE}/sessions/${sessionId}/context-usage`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(usage)
            }).catch(() => {})
          }

          // Agent回复时发送通知（如果页面不在前台）
          if (msg.type === 'assistant' && document.hidden) {
            const content = typeof msg.content === 'string'
              ? msg.content
              : JSON.stringify(msg.content)
            notification.notifyAgentReply('Agent回复', content)
          }

          // 错误消息通知
          if (msg.type === 'error') {
            notification.notifyError(msg.content)
          }
        } catch (e) {
          console.error('解析消息失败:', e)
        }
      }

      ws.onclose = () => {
        if (connectTimeoutRef.current) clearTimeout(connectTimeoutRef.current)
        setConnected(false)
        console.log('WebSocket已断开')

        // 自动重连
        if (reconnectAttempts < maxReconnectAttempts) {
          const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000) // 指数退避，最大30秒
          console.log(`${delay}ms后尝试重连 (${reconnectAttempts + 1}/${maxReconnectAttempts})`)

          setStatusMessage(`⚠️ 连接断开，${delay/1000}秒后自动重连...`)

          reconnectTimeout = setTimeout(() => {
            reconnectAttempts++
            connectWebSocket()
          }, delay)
        } else {
          setStatusMessage('❌ 连接失败，请刷新页面重试')
        }
      }

      ws.onerror = (error: Event) => {
        console.error('WebSocket错误:', error)
      }
    }

    connectWebSocket()

     return () => {
       isCleanedUp = true
       if (connectTimeoutRef.current) {
         clearTimeout(connectTimeoutRef.current)
       }
       if (reconnectTimeout) {
         clearTimeout(reconnectTimeout)
       }
       if (pingInterval) {
         clearInterval(pingInterval)
       }
       if (pongTimeout) {
         clearTimeout(pongTimeout)
       }
       if (wsRef.current) {
         wsRef.current.close()
       }
    }
  }, [sessionId])

  // 点击外部关闭工作流下拉菜单
  useEffect(() => {
    if (!showWorkflowDropdown) return
    const handler = (e: MouseEvent) => {
      if (workflowDropdownRef.current && !workflowDropdownRef.current.contains(e.target as Node)) {
        setShowWorkflowDropdown(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showWorkflowDropdown])

  // 点击外部关闭选项弹出菜单
  useEffect(() => {
    if (!openPopover) return
    const handler = (e: MouseEvent) => {
      if (!(e.target as Element)?.closest('.option-popover')) {
        setOpenPopover(null)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [openPopover])

  // 更新选项
  const updateOption = (type: string, value: string) => {
    if (type === 'mode') setCurrentMode(value)
    if (type === 'model') setCurrentModel(value)
    if (type === 'effort') setCurrentEffort(value)

    // 通过WebSocket发送更新
    if (wsRef.current && wsRef.current.readyState === 1) {
      wsRef.current.send(JSON.stringify({
        type: 'command',
        command: `set_${type}`,
        params: { [type]: value }
      }))
    }

    // 通知父组件
    if (onOptionsChange) {
      onOptionsChange({
        mode: type === 'mode' ? value : currentMode,
        model: type === 'model' ? value : currentModel,
        effort: type === 'effort' ? value : currentEffort
      })
    }
  }

  // 监听命令面板发送的消息
  useEffect(() => {
    const handleSendMessage = (e: CustomEvent) => {
      if (e.detail?.message) {
        // 如果命令带 prefix 且输入框有内容，拼接输入框内容
        let finalMessage = e.detail.message
        if (e.detail.prefix && input.trim()) {
          finalMessage = e.detail.prefix + input.trim()
        }
        setInput(finalMessage)
        setTimeout(() => {
          if (wsRef.current && wsRef.current.readyState === 1) {
            setMessages(prev => [...prev, { type: 'user', content: finalMessage }])
            wsRef.current.send(JSON.stringify({
              type: 'user_input',
              content: finalMessage
            }))
            clearInput()
          }
        }, 100)
      }
    }

    window.addEventListener('send-message', handleSendMessage as EventListener)
    return () => window.removeEventListener('send-message', handleSendMessage as EventListener)
  }, [input])

  // 删除消息
  const handleDeleteMessage = async (time?: number) => {
    if (!confirm('确定要删除这条消息吗？')) return

    try {
      const response = await fetch(`${API_BASE}/sessions/${sessionId}/messages`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ time })
      })
      const data = await response.json()
      if (data.success) {
        setMessages(prev => prev.filter(m => m.time !== time))
      } else if (data.error) {
        toast.error('删除失败: ' + data.error)
      }
    } catch (error: any) {
      console.error('删除消息失败:', error)
      toast.error('删除失败: ' + error.message)
    }
  }


  // 处理剪切板粘贴
  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return

    const newAttachments: Attachment[] = []

    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault()
        const file = item.getAsFile()
        if (file) {
          const uploaded = await uploadFile(file)
          if (uploaded) {
            newAttachments.push({
              type: 'image',
              name: file.name || 'pasted-image.png',
              url: uploaded.url,
              size: file.size
            })
          }
        }
      } else if (item.kind === 'file') {
        e.preventDefault()
        const file = item.getAsFile()
        if (file) {
          const uploaded = await uploadFile(file)
          if (uploaded) {
            newAttachments.push({
              type: 'file',
              name: file.name,
              url: uploaded.url,
              size: file.size
            })
          }
        }
      }
    }

    if (newAttachments.length > 0) {
      setAttachments(prev => [...prev, ...newAttachments])
    }
  }, [])

  // 上传单个文件
  const uploadFile = async (file: File): Promise<UploadFileResult | null> => {
    setUploading(true)
    try {
      const formData = new FormData()
      formData.append('files', file)

      const response = await fetch(`${API_BASE}/upload`, {
        method: 'POST',
        body: formData
      })

      const data = await response.json()
      if (data.success && data.files?.length > 0) {
        return data.files[0]
      }
      if (data.error) {
        toast.error('文件上传失败: ' + data.error)
      }
    } catch (error: any) {
      console.error('上传失败:', error)
      toast.error('文件上传失败: ' + error.message)
    } finally {
      setUploading(false)
    }
    return null
  }

  // 处理文件选择
  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length === 0) return

    setUploading(true)
    try {
      const formData = new FormData()
      files.forEach(file => formData.append('files', file))

      const response = await fetch(`${API_BASE}/upload`, {
        method: 'POST',
        body: formData
      })

      const data = await response.json()
      if (data.success && data.files) {
        const newAttachments: Attachment[] = data.files.map((file: any) => ({
          type: file.mimetype.startsWith('image/') ? 'image' : 'file',
          name: file.originalName,
          url: file.url,
          size: file.size
        }))
        setAttachments(prev => [...prev, ...newAttachments])
      } else if (data.error) {
        toast.error('文件上传失败: ' + data.error)
      }
    } catch (error: any) {
      console.error('上传失败:', error)
      toast.error('文件上传失败: ' + error.message)
    } finally {
      setUploading(false)
      if (fileInputRef.current) {
        fileInputRef.current.value = ''
      }
    }
  }

  // 处理拖拽
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(true)
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
  }

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)

    const files = Array.from(e.dataTransfer?.files || [])
    if (files.length === 0) return

    setUploading(true)
    try {
      const formData = new FormData()
      files.forEach(file => formData.append('files', file))

      const response = await fetch(`${API_BASE}/upload`, {
        method: 'POST',
        body: formData
      })

      const data = await response.json()
      if (data.success && data.files) {
        const newAttachments: Attachment[] = data.files.map((file: any) => ({
          type: file.mimetype.startsWith('image/') ? 'image' : 'file',
          name: file.originalName,
          url: file.url,
          size: file.size
        }))
        setAttachments(prev => [...prev, ...newAttachments])
      } else if (data.error) {
        toast.error('文件上传失败: ' + data.error)
      }
    } catch (error: any) {
      console.error('上传失败:', error)
      toast.error('文件上传失败: ' + error.message)
    } finally {
      setUploading(false)
    }
  }

  // 移除附件
  const removeAttachment = (index: number) => {
    setAttachments(prev => prev.filter((_, i) => i !== index))
  }

  // 发送消息
  const sendMessage = async () => {
    if (isWorking || isStarting || isRestoringMemory || splitAnalyzing) return
    if ((!input.trim() && attachments.length === 0) || !wsRef.current || wsRef.current.readyState !== 1) {
      return
    }

    let messageContent = input
    if (attachments.length > 0) {
      const attachmentText = attachments.map(att => {
        if (att.type === 'image') {
          return `[图片: ${att.name}](${att.url})`
        }
        return `[文件: ${att.name}](${att.url})`
      }).join('\n')
      messageContent = input ? `${input}\n\n${attachmentText}` : attachmentText
    }

    // 拆分模式：先分析任务
    if (sendMode === 'split') {
      setSplitAnalyzing(true)
      try {
        const res = await fetch(`${API_BASE}/sessions/${sessionId}/split`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: messageContent })
        })
        const data = await res.json()
        if (data.shouldSplit && data.subtasks?.length > 0) {
          // 使用后端生成的子任务 ID（确保 WebSocket 消息能正确匹配）
          setSubtasks(data.subtasks.map((s: SubtaskData) => ({ ...s, messages: s.messages || [] })))
          setShowSubtaskPanel(true)
          sessionStorage.removeItem(`subtaskClosed_${sessionId}`)
          // 将用户消息显示在聊天中
          setMessages(prev => [...prev, { type: 'user', content: messageContent }])
        } else {
          // 不需要拆分，当作普通消息发送
          toast.info('该任务不需要拆分，以普通模式执行')
          // 继续普通发送
          setMessages(prev => [...prev, { type: 'user', content: messageContent }])
          wsRef.current!.send(JSON.stringify({ type: 'user_input', content: messageContent }))
        }
      } catch (err: any) {
        toast.error('任务分析失败: ' + err.message)
      } finally {
        setSplitAnalyzing(false)
      }
      setSendMode('normal') // 发送后自动切回普通模式，防止重复拆分
      clearInput()
      setAttachments([])
      setQuoteReply(null)
      return
    }

    // 普通模式：现有逻辑
    setMessages(prev => [...prev, {
      type: 'user',
      content: messageContent,
      attachments: attachments.length > 0 ? [...attachments] : undefined,
      quote: quoteReply || undefined
    }])

    wsRef.current.send(JSON.stringify({
      type: 'user_input',
      content: messageContent,
      attachments: attachments.length > 0 ? attachments : undefined,
      quote: quoteReply || undefined
    }))

    clearInput()
    setAttachments([])
    setQuoteReply(null) // 清除引用
  }

  // 重新发送消息
  const handleResend = (content: string) => {
    if (isWorking || isStarting || isRestoringMemory) return
    if (!content || !wsRef.current || wsRef.current.readyState !== 1) return

    setMessages(prev => [...prev, { type: 'user', content }])
    wsRef.current.send(JSON.stringify({ type: 'user_input', content }))
    clearInput()
  }

  // 子任务处理函数
  const handleExecuteSubtask = async (subtaskId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/subtasks/${subtaskId}/execute`, { method: 'POST' })
    } catch (err: any) {
      toast.error('执行子任务失败: ' + err.message)
    }
  }

  const handleExecuteAllSubtasks = async () => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/subtasks/execute-all`, { method: 'POST' })
    } catch (err: any) {
      toast.error('执行子任务失败: ' + err.message)
    }
  }

  const handleCancelSubtask = async (subtaskId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/subtasks/${subtaskId}/cancel`, { method: 'POST' })
    } catch (err: any) {
      toast.error('取消子任务失败: ' + err.message)
    }
  }

  const handleViewSubtask = (subtaskId: string) => {
    setViewingSubtaskId(subtaskId)
    setActiveTab('subtasks')
  }

  // 工作流处理函数
  const handleWorkflowSave = async (def: { name: string; description: string; steps: WorkflowStepDef[] }): Promise<string | null> => {
    try {
      const res = await fetch(`${API_BASE}/sessions/${sessionId}/workflow-defs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(def)
      })
      const data = await res.json()
      if (data.id) {
        setWorkflowDefs(prev => [...prev, data])
        setShowWorkflowEditor(false)
        toast.success('工作流已保存')
        return data.id
      }
      return null
    } catch (err: any) {
      toast.error('保存失败: ' + err.message)
      return null
    }
  }

  const handleWorkflowSaveAndRun = async (def: { name: string; description: string; steps: WorkflowStepDef[] }) => {
    try {
      // 先保存定义
      const defRes = await fetch(`${API_BASE}/sessions/${sessionId}/workflow-defs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(def)
      })
      const defData = await defRes.json()
      if (defData.id) setWorkflowDefs(prev => [...prev, defData])
      // 创建实例并启动
      const runRes = await fetch(`${API_BASE}/sessions/${sessionId}/workflows`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defId: defData.id, name: def.name, description: def.description, steps: def.steps })
      })
      const runData = await runRes.json()
      if (runData.id) {
        setWorkflows(prev => [...prev, runData])
        setActiveWorkflow(runData)
        setActiveTab('workflow')
      }
      setShowWorkflowEditor(false)
      toast.success('工作流已启动')
    } catch (err: any) {
      toast.error('启动失败: ' + err.message)
    }
  }

  const handleWorkflowSaveAsTemplate = async (def: { name: string; description: string; steps: WorkflowStepDef[] }) => {
    try {
      const res = await fetch(`${API_BASE}/workflow-templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(def)
      })
      const data = await res.json()
      if (data.id) {
        setWorkflowTemplates(prev => [{ id: data.id, name: def.name, steps: def.steps, createdAt: Date.now(), usageCount: 0 }, ...prev])
      }
      toast.success('已保存为模板')
    } catch (err: any) {
      toast.error('保存模板失败: ' + err.message)
    }
  }

  const handleDeleteWorkflowDef = async (defId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/workflow-defs/${defId}`, { method: 'DELETE' })
      setWorkflowDefs(prev => prev.filter(d => d.id !== defId))
      toast.success('已删除工作流定义')
    } catch (err: any) {
      toast.error('删除失败: ' + err.message)
    }
  }

  const handleDeleteWorkflowTemplate = async (templateId: string) => {
    try {
      await fetch(`${API_BASE}/workflow-templates/${templateId}`, { method: 'DELETE' })
      setWorkflowTemplates(prev => prev.filter(t => t.id !== templateId))
      toast.success('已删除模板')
    } catch (err: any) {
      toast.error('删除模板失败: ' + err.message)
    }
  }

  const handlePauseWorkflow = async (workflowId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/workflows/${workflowId}/pause`, { method: 'POST' })
      setWorkflows(prev => prev.map(w => w.id === workflowId ? { ...w, status: 'paused' } : w))
      if (activeWorkflow?.id === workflowId) setActiveWorkflow(prev => prev ? { ...prev, status: 'paused' } : null)
    } catch (err: any) {
      toast.error('暂停失败: ' + err.message)
    }
  }

  const handleCancelWorkflow = async (workflowId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/workflows/${workflowId}/cancel`, { method: 'POST' })
      setWorkflows(prev => prev.map(w => w.id === workflowId ? { ...w, status: 'cancelled' } : w))
      if (activeWorkflow?.id === workflowId) setActiveWorkflow(prev => prev ? { ...prev, status: 'cancelled' } : null)
    } catch (err: any) {
      toast.error('取消失败: ' + err.message)
    }
  }

  const handleRetryWorkflowStep = async (workflowId: string, stepId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/workflows/${workflowId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stepId })
      })
    } catch (err: any) {
      toast.error('重试失败: ' + err.message)
    }
  }

  const handleLoadWorkflowFromTemplate = async (templateId: string) => {
    try {
      const res = await fetch(`${API_BASE}/workflow-templates/${templateId}/use`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId })
      })
      const data = await res.json()
      if (data.id) {
        setEditingWorkflowDef(data)
        setShowWorkflowEditor(true)
      }
      setShowWorkflowDropdown(false)
    } catch (err: any) {
      toast.error('加载模板失败: ' + err.message)
    }
  }

  // 加载定时调度列表
  const loadSchedules = async () => {
    try {
      const res = await fetch(`${API_BASE}/sessions/${sessionId}/workflow-schedules`)
      const data = await res.json()
      setSchedules(data.schedules || [])
    } catch {}
  }

  // 创建定时调度
  const handleScheduleWorkflow = async (scheduledAt: number) => {
    if (!scheduleDef) return
    try {
      const res = await fetch(`${API_BASE}/sessions/${sessionId}/workflow-schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defId: scheduleDef.id, scheduledAt })
      })
      const data = await res.json()
      if (data.id) {
        setSchedules(prev => [...prev, data])
        toast.success(`已设置定时执行: ${new Date(scheduledAt).toLocaleString('zh-CN')}`)
      }
      setShowScheduleModal(false)
      setScheduleDef(null)
    } catch (err: any) {
      toast.error('设置定时失败: ' + err.message)
    }
  }

  // 取消定时调度
  const handleCancelSchedule = async (scheduleId: string) => {
    try {
      await fetch(`${API_BASE}/sessions/${sessionId}/workflow-schedules/${scheduleId}`, { method: 'DELETE' })
      setSchedules(prev => prev.filter(s => s.id !== scheduleId))
      toast.success('已取消定时')
    } catch (err: any) {
      toast.error('取消失败: ' + err.message)
    }
  }

  // 合并连续的 tool_use 消息（与主聊天窗口一致）
  const mergeToolMessages = (msgs: ChatMessage[]): ChatMessage[] => {
    if (!msgs || msgs.length === 0) return []
    const merged: ChatMessage[] = []
    let totalToolCalls = 0
    for (const msg of msgs) {
      if (msg.type === 'tool_use') {
        totalToolCalls++
        // 从后往前找最近的 tool_use
        let toolSlotIdx = -1
        for (let i = merged.length - 1; i >= 0; i--) {
          if (merged[i].type === 'tool_use') { toolSlotIdx = i; break }
          if (merged[i].type === 'user' || merged[i].type === 'error') break
        }
        if (toolSlotIdx >= 0) {
          merged[toolSlotIdx] = { ...msg, toolCount: totalToolCalls }
        } else {
          merged.push({ ...msg, toolCount: totalToolCalls })
        }
      } else if (msg.type === 'tool_result') {
        // 跳过 tool_result，不显示
      } else {
        totalToolCalls = 0
        merged.push(msg)
      }
    }
    return merged
  }

  const handleCloseSubtaskPanel = () => {
    setShowSubtaskPanel(false)
    sessionStorage.setItem(`subtaskClosed_${sessionId}`, '1')
    if (onSubtaskPanelClose) onSubtaskPanelClose()
  }

  // 点击上下文百分比 - 通过 WebSocket 发送 /compact 命令
  const handleContextClick = () => {
    if (contextUsage.percentage < 50 || isWorking) return;

    if (confirm(`上下文已使用 ${contextUsage.percentage}%，是否压缩以释放空间？`)) {
      if (wsRef.current && wsRef.current.readyState === 1) {
        setMessages(prev => [...prev, { type: 'user', content: '/compact' }])
        wsRef.current.send(JSON.stringify({
          type: 'user_input',
          content: '/compact'
        }))
      }
    }
  };

  // 按Shift+Enter发送，Enter换行
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      if (!isWorking && !isStarting && !isRestoringMemory && !splitAnalyzing) {
        sendMessage()
      }
    }
  }

  // 格式化文件大小
  const formatSize = (bytes: number): string => {
    if (bytes < 1024) return bytes + ' B'
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  }

  return (
    <div
      className={`h-full flex flex-col relative ${dragOver ? 'ring-2 ring-inset' : ''}`}
      style={{
        background: 'var(--bg-primary)',
        '--tw-ring-color': 'var(--accent-primary)',
        minHeight: 0,
      } as React.CSSProperties}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag overlay */}
      {dragOver && (
        <div className="absolute inset-0 z-10 pointer-events-none flex items-center justify-center"
          style={{ background: 'var(--accent-primary-soft)' }}>
          <div className="px-6 py-4 rounded-xl border-2 border-dashed"
            style={{ borderColor: 'var(--accent-primary)', background: 'var(--bg-secondary)' }}>
            <p className="text-lg" style={{ color: 'var(--accent-primary)' }}>📎 松开鼠标上传文件</p>
          </div>
        </div>
      )}

      {/* Subtask Panel */}
      <SubtaskPanel
        subtasks={subtasks}
        show={showSubtaskPanel}
        onToggle={() => setShowSubtaskPanel(!showSubtaskPanel)}
        onExecute={handleExecuteSubtask}
        onExecuteAll={handleExecuteAllSubtasks}
        onCancel={handleCancelSubtask}
        onViewResult={handleViewSubtask}
        onClose={handleCloseSubtaskPanel}
      />

      {/* Tab Bar - when subtasks, workflows or loops exist */}
      {(subtasks.length > 0 || workflowDefs.length > 0 || workflows.length > 0 || loopDefs.length > 0 || activeLoops.length > 0) && (
        <div className="flex border-b" style={{ borderColor: 'var(--border-subtle)' }}>
          <button
            onClick={() => setActiveTab('main')}
            className={`tab-btn ${activeTab === 'main' ? 'active' : ''}`}
            style={{ flex: 'none', padding: '8px 16px' }}
          >
            主任务
          </button>
          {subtasks.length > 0 && (
            <button
              onClick={() => setActiveTab('subtasks')}
              className={`tab-btn ${activeTab === 'subtasks' ? 'active' : ''}`}
              style={{ flex: 'none', padding: '8px 16px' }}
            >
              子任务
              {subtasks.filter(s => s.status === 'running').length > 0 && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full text-xs"
                      style={{ background: 'var(--warning)', color: 'white', fontSize: '0.65rem' }}>
                  {subtasks.filter(s => s.status === 'running').length}
                </span>
              )}
            </button>
          )}
          {(workflowDefs.length > 0 || workflows.length > 0) && (
            <button
              onClick={() => setActiveTab('workflow')}
              className={`tab-btn ${activeTab === 'workflow' ? 'active' : ''}`}
              style={{ flex: 'none', padding: '8px 16px' }}
            >
              工作流
              {workflows.filter(w => w.status === 'running').length > 0 && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full text-xs"
                      style={{ background: 'var(--accent-primary)', color: 'white', fontSize: '0.65rem' }}>
                  {workflows.filter(w => w.status === 'running').length}
                </span>
              )}
            </button>
          )}
          {(loopDefs.length > 0 || activeLoops.length > 0) && (
            <button
              onClick={() => setActiveTab('loops')}
              className={`tab-btn ${activeTab === 'loops' ? 'active' : ''}`}
              style={{ flex: 'none', padding: '8px 16px' }}
            >
              循环
              {activeLoops.filter(l => l.status === 'running').length > 0 && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full text-xs"
                      style={{ background: 'var(--warning)', color: 'white', fontSize: '0.65rem' }}>
                  {activeLoops.filter(l => l.status === 'running').length}
                </span>
              )}
            </button>
          )}
        </div>
      )}

      {/* Goal Status Bar - 隐藏：目标监控功能暂不完善，后期再考虑
      <GoalStatusBar sessionId={sessionId} />
      */}

      {/* Main Chat Tab */}
      {activeTab === 'main' && (
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto p-3 space-y-4 message-list"
        style={{
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch'
        } as React.CSSProperties}
      >
        {isLoadingSession && (
          <div className="flex items-center justify-center py-12">
            <div className="flex flex-col items-center gap-3" style={{ color: 'var(--text-muted)' }}>
              <div className="animate-spin rounded-full h-8 w-8 border-b-2" style={{ borderColor: 'var(--accent-primary)' }}></div>
              <span className="text-sm">正在加载会话，请稍等...</span>
            </div>
          </div>
        )}
        {!isLoadingSession && messages.length === 0 && (
          <div className="text-center mt-20" style={{ color: 'var(--text-muted)', animation: 'slideUp 0.5s ease' }}>
            <p className="text-4xl mb-3">💬</p>
            <p className="text-lg font-medium" style={{ color: 'var(--text-secondary)' }}>开始对话吧</p>
            <p className="text-sm mt-2">输入消息与 Agent 交互</p>
            <div className="mt-4 text-xs space-y-1" style={{ color: 'var(--text-muted)' }}>
              <p>📎 支持拖拽文件上传</p>
              <p>📋 支持 Ctrl+V 粘贴图片</p>
            </div>
          </div>
        )}

        {hasMore && messages.length > 0 && (
          <div className="flex justify-center py-4">
            <button
              onClick={loadMoreMessages}
              disabled={loadingMore}
              className="btn-pill"
            >
              {loadingMore ? (
                <span className="flex items-center gap-2">
                  <span className="animate-spin">⏳</span>
                  加载中...
                </span>
              ) : '加载更早的消息'}
            </button>
          </div>
        )}

        {messages.length > 0 && (
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              width: '100%',
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const msg = messages[virtualItem.index]
              return (
                <div
                  key={virtualItem.key}
                  ref={virtualizer.measureElement}
                  data-index={virtualItem.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualItem.start}px)`,
                    marginBottom: '1rem',
                  }}
                >
                  <Message
                    key={msg.time || virtualItem.index}
                    message={msg}
                    index={virtualItem.index}
                    onDelete={(deleteIndex) => handleDeleteMessage(msg.time)}
                    onQuote={setQuoteReply}
                    onResend={handleResend}
                    onBeautify={(code) => {
                      setBeautifyCode(code)
                      setShowBeautifyModal(true)
                    }}
                  />
                </div>
              )
            })}
          </div>
        )}

      </div>
      )}

      {/* Subtask Chat Tab */}
      {activeTab === 'subtasks' && (
      <div
        ref={subtaskScrollRef}
        className="flex-1 overflow-y-auto p-3 space-y-4 message-list"
        style={{
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch'
        } as React.CSSProperties}
      >
        {viewingSubtaskId ? (() => {
          const task = subtasks.find(s => s.id === viewingSubtaskId)
          if (!task) {
            return (
              <div className="text-center mt-20" style={{ color: 'var(--text-muted)' }}>
                <p>子任务不存在或已删除</p>
              </div>
            )
          }
          return (
            <>
              {/* Subtask header */}
              <div className="rounded-lg p-3 mb-4" style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}>
                <div className="flex items-center gap-2 mb-1">
                  <span>{task.status === 'pending' ? '⏳' : task.status === 'running' ? '🔄' : task.status === 'done' ? '✅' : '❌'}</span>
                  <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                    {task.description}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-xs" style={{ color: 'var(--text-muted)' }}>
                  <span>复杂度: {task.complexity}</span>
                  <span>状态: {task.status}</span>
                  {task.error && <span style={{ color: 'var(--error)' }}>错误: {task.error}</span>}
                </div>
              </div>

              {/* Subtask messages */}
              {task.messages && task.messages.length > 0 ? (
                mergeToolMessages(task.messages).map((msg, idx) => (
                  <Message
                    key={msg.time || idx}
                    message={msg}
                    index={idx}
                  />
                ))
              ) : task.result ? (
                <Message
                  message={{ type: 'assistant', content: task.result, time: task.createdAt }}
                  index={0}
                />
              ) : (
                <div className="text-center mt-12" style={{ color: 'var(--text-muted)' }}>
                  <p className="text-sm">暂无消息</p>
                </div>
              )}
            </>
          )
        })() : (
          <div className="text-center mt-20" style={{ color: 'var(--text-muted)' }}>
            <p className="text-4xl mb-3">📋</p>
            <p className="text-lg font-medium" style={{ color: 'var(--text-secondary)' }}>选择一个子任务查看</p>
            <p className="text-sm mt-2">点击上方子任务列表中的"查看"按钮</p>
          </div>
        )}
      </div>
      )}

      {/* Workflow Tab */}
      {activeTab === 'workflow' && (
      <div className="flex-1 overflow-y-auto p-3" style={{ overscrollBehaviorY: 'contain' }}>
        {activeWorkflow ? (
          <WorkflowPanel
            workflow={activeWorkflow}
            onPause={handlePauseWorkflow}
            onCancel={handleCancelWorkflow}
            onRetryStep={handleRetryWorkflowStep}
            onClose={() => setActiveWorkflow(null)}
          />
        ) : (
          <div className="space-y-3">
            {/* 执行中的工作流 */}
            {workflows.map(w => (
              <div key={w.id} className="rounded-lg p-3 cursor-pointer hover:opacity-80"
                   style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
                   onClick={() => setActiveWorkflow(w)}>
                <div className="flex items-center justify-between">
                  <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{w.name}</span>
                  <span className="text-xs px-2 py-0.5 rounded-full"
                        style={{ background: w.status === 'running' ? 'var(--accent-primary)' : w.status === 'done' ? 'var(--success)' : 'var(--bg-hover)', color: 'var(--text-primary)' }}>
                    {w.status === 'running' ? '执行中' : w.status === 'done' ? '完成' : w.status === 'error' ? '出错' : w.status}
                  </span>
                </div>
                <div className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                  {w.steps.filter(s => s.status === 'done').length}/{w.steps.length} 步骤完成
                </div>
              </div>
            ))}
            {/* 已保存的工作流定义 */}
            {workflowDefs.length > 0 && (
              <div className="mt-4">
                <div className="text-xs font-medium mb-2" style={{ color: 'var(--text-muted)' }}>已保存的工作流定义</div>
                {workflowDefs.map((def: any) => {
                  const lastRun = workflows.find(w => w.defId === def.id)
                  const pendingSchedule = schedules.find(s => s.workflowDefId === def.id && s.status === 'pending')
                  return (
                    <div key={def.id} className="rounded-lg p-3 mb-2" style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}>
                      <div className="flex items-center justify-between">
                        <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{def.name}</span>
                        <div className="flex gap-2">
                          <button className="text-xs px-2 py-0.5 rounded"
                                  style={{ background: 'var(--accent-primary)', color: 'white' }}
                                  onClick={async () => {
                                    const res = await fetch(`${API_BASE}/sessions/${sessionId}/workflows`, {
                                      method: 'POST',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ defId: def.id, name: def.name, description: def.description, steps: def.steps })
                                    })
                                    const data = await res.json()
                                    if (data.id) {
                                      setWorkflows(prev => [...prev, data])
                                      setActiveWorkflow(data)
                                    }
                                  }}>
                            运行
                          </button>
                          <button className="text-xs px-2 py-0.5 rounded"
                                  style={{ background: 'var(--bg-hover)', color: 'var(--text-primary)' }}
                                  onClick={() => { setEditingWorkflowDef(def); setShowWorkflowEditor(true) }}>
                            编辑
                          </button>
                          <button className="text-xs px-2 py-0.5 rounded"
                                  style={{ background: 'var(--error-soft, #fef2f2)', color: 'var(--error, #ef4444)' }}
                                  onClick={() => handleDeleteWorkflowDef(def.id)}>
                            删除
                          </button>
                        </div>
                      </div>
                      <div className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                        {def.steps.length} 个步骤
                        {lastRun && <span className="ml-2">· 上次运行: {lastRun.status === 'done' ? '完成' : lastRun.status === 'running' ? '执行中' : lastRun.status}</span>}
                      </div>
                      {pendingSchedule && (
                        <div className="flex items-center gap-2 mt-1.5 text-xs" style={{ color: 'var(--accent-primary)' }}>
                          <span>定时: {new Date(pendingSchedule.scheduledAt).toLocaleString('zh-CN')}</span>
                          <button className="px-1.5 py-0.5 rounded hover:opacity-80"
                                  style={{ background: 'var(--error-soft, #fef2f2)', color: 'var(--error, #ef4444)' }}
                                  onClick={() => handleCancelSchedule(pendingSchedule.id)}>
                            取消定时
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
            {workflows.length === 0 && workflowDefs.length === 0 && (
              <div className="text-center mt-20" style={{ color: 'var(--text-muted)' }}>
                <p className="text-4xl mb-3">🔄</p>
                <p className="text-lg font-medium" style={{ color: 'var(--text-secondary)' }}>暂无工作流</p>
                <p className="text-sm mt-2">点击下方"工作流"按钮创建工作流</p>
              </div>
            )}
          </div>
        )}
      </div>
      )}

      {/* Loops Tab */}
      {activeTab === 'loops' && (
      <div className="flex-1 overflow-y-auto p-3" ref={loopScrollRef} style={{ overscrollBehaviorY: 'contain' }}>
        <div className="space-y-3">
          {/* 刷新按钮 */}
          <div className="flex justify-end">
            <button onClick={loadLoopData} className="text-xs px-2 py-1 rounded"
                    style={{ background: 'var(--bg-hover)', color: 'var(--text-secondary)' }}>
              刷新
            </button>
          </div>

          {/* 执行中的循环 */}
          {activeLoops.filter(l => l.status === 'running' || l.status === 'paused').length > 0 && (
            <div>
              <div className="text-xs font-medium mb-2" style={{ color: 'var(--text-muted)' }}>执行中</div>
              {activeLoops.filter(l => l.status === 'running' || l.status === 'paused').map(l => (
                <div key={l.id} className="rounded-lg p-3 mb-2"
                     style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}>
                  <div className="flex items-center justify-between">
                    <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{l.name}</span>
                    <div className="flex items-center gap-2">
                      <span className="text-xs px-2 py-0.5 rounded-full"
                            style={{ background: l.status === 'running' ? 'var(--warning)' : 'var(--bg-hover)', color: l.status === 'running' ? 'white' : 'var(--text-primary)' }}>
                        {l.status === 'running' ? '执行中' : '暂停'}
                      </span>
                      {l.status === 'paused' && (
                        <button
                          onClick={async () => {
                            try {
                              await fetch(`${API_BASE}/sessions/${sessionId}/loops/${l.id}/resume`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' }
                              })
                              toast.success('循环已继续')
                            } catch (err: any) {
                              toast.error('继续失败: ' + err.message)
                            }
                          }}
                          className="text-xs px-2 py-0.5 rounded"
                          style={{ background: 'var(--success)', color: 'white' }}
                        >
                          继续
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
                    迭代 {l.currentIteration || 0}/{l.maxIterations || 0}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 循环消息日志 */}
          {loopMessages.length > 0 && (
            <div>
              <div className="text-xs font-medium mb-2" style={{ color: 'var(--text-muted)' }}>执行日志</div>
              <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}>
                {loopMessages.map((msg, idx) => (
                  <div key={idx} className="text-xs" style={{
                    color: msg.type === 'status' ? 'var(--accent-primary)' :
                           msg.type === 'iteration' ? 'var(--text-secondary)' : 'var(--text-primary)'
                  }}>
                    <span style={{ color: 'var(--text-muted)', marginRight: 8 }}>
                      {new Date(msg.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                    {msg.content}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 已完成的循环 */}
          {activeLoops.filter(l => l.status !== 'running' && l.status !== 'paused').length > 0 && (
            <div>
              <div className="text-xs font-medium mb-2" style={{ color: 'var(--text-muted)' }}>已完成</div>
              {activeLoops.filter(l => l.status !== 'running' && l.status !== 'paused').map(l => (
                <div key={l.id} className="rounded-lg p-3 mb-2"
                     style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}>
                  <div className="flex items-center justify-between">
                    <span className="font-medium" style={{ color: 'var(--text-primary)' }}>{l.name}</span>
                    <span className="text-xs px-2 py-0.5 rounded-full"
                          style={{ background: l.status === 'completed' ? 'var(--success)' : l.status === 'error' ? 'var(--error)' : 'var(--bg-hover)', color: 'white' }}>
                      {l.status === 'completed' ? '完成' : l.status === 'error' ? '出错' : l.status === 'cancelled' ? '取消' : l.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 空状态 */}
          {activeLoops.length === 0 && loopMessages.length === 0 && (
            <div className="text-center mt-20" style={{ color: 'var(--text-muted)' }}>
              <p className="text-4xl mb-3">🔁</p>
              <p className="text-lg font-medium" style={{ color: 'var(--text-secondary)' }}>暂无循环</p>
              <p className="text-sm mt-2">在右侧栏循环管理中创建并运行循环</p>
            </div>
          )}
        </div>
      </div>
      )}

      {/* Code Beautify Modal */}
      {showBeautifyModal && (
        <CodeBeautifyModal
          originalCode={beautifyCode}
          language={beautifyLanguage || undefined}
          onClose={() => {
            setShowBeautifyModal(false)
            setBeautifyCode('')
            setBeautifyLanguage('')
          }}
          onApply={(beautifiedCode) => {
            setInput(beautifiedCode)
            setShowBeautifyModal(false)
            setBeautifyCode('')
            setBeautifyLanguage('')
          }}
        />
      )}

      {/* Workflow Editor Modal */}
      {showWorkflowEditor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.5)' }}
             onMouseDown={(e) => { if (e.target === e.currentTarget) setShowWorkflowEditor(false) }}>
          <div className="rounded-xl shadow-2xl w-full max-w-2xl max-h-[85vh] overflow-y-auto"
               style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)' }}
               onMouseDown={e => e.stopPropagation()}>
            <WorkflowEditor
              initialDef={editingWorkflowDef}
              models={models}
              onSave={handleWorkflowSave}
              onSaveAndRun={handleWorkflowSaveAndRun}
              onSaveAsTemplate={handleWorkflowSaveAsTemplate}
              onSchedule={async (def) => {
                let defId = editingWorkflowDef?.id
                if (!defId) {
                  defId = await handleWorkflowSave(def)
                }
                if (defId) {
                  setShowWorkflowEditor(false)
                  setScheduleDef({ id: defId, name: def.name })
                  setShowScheduleModal(true)
                }
              }}
              onCancel={() => { setShowWorkflowEditor(false); setEditingWorkflowDef(null) }}
            />
          </div>
        </div>
      )}

      {/* Schedule Modal */}
      {showScheduleModal && scheduleDef && (
        <ScheduleModal
          workflowName={scheduleDef.name}
          onConfirm={handleScheduleWorkflow}
          onCancel={() => { setShowScheduleModal(false); setScheduleDef(null) }}
        />
      )}

      {/* Bottom input area */}
      <div style={{ borderTop: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
        {/* Attachments preview */}
        {attachments.length > 0 && (
          <div className="px-4 py-2 border-b" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="flex flex-wrap gap-2">
              {attachments.map((att, idx) => (
                <div
                  key={idx}
                  className="relative group card p-2 flex items-center gap-2 max-w-[200px]"
                >
                  {att.type === 'image' ? (
                    <img src={att.url} alt={att.name} className="w-10 h-10 object-cover rounded-lg" />
                  ) : (
                    <div className="w-10 h-10 rounded-lg flex items-center justify-center"
                      style={{ background: 'var(--bg-hover)' }}>📄</div>
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="text-xs truncate" style={{ color: 'var(--text-primary)' }}>{att.name}</p>
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{formatSize(att.size)}</p>
                  </div>
                  <button
                    onClick={() => removeAttachment(idx)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full text-xs opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"
                    style={{ background: 'var(--error)', color: '#fff' }}
                  >✕</button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Quote preview */}
        {quoteReply && (
          <div className="px-4 pt-2">
            <QuoteReply quote={quoteReply} onRemove={() => setQuoteReply(null)} />
          </div>
        )}

        {/* Component library panel */}
        {showComponentLib && (
          <div className="px-3 pt-3">
            <ComponentLibPanel
              workdir={workdir}
              onSelect={(code) => {
                setInput((prev) => (prev ? prev + '\n' + code : code))
                setShowComponentLib(false)
              }}
              onClose={() => setShowComponentLib(false)}
            />
          </div>
        )}

        {/* Prompt Template Panel */}
        {showTemplatePanel && (
          <div className="px-3 pb-2">
            <PromptTemplatePanel
              onSelect={(content) => {
                setInput((prev) => (prev ? prev + '\n' + content : content))
                setShowTemplatePanel(false)
              }}
              onClose={() => setShowTemplatePanel(false)}
            />
          </div>
        )}

        {/* Design System Panel */}
        {showDesignSystem && (
          <div className="px-3 pb-2">
            <DesignSystemPanel
              workdir={workdir}
              onClose={() => setShowDesignSystem(false)}
            />
          </div>
        )}

        {/* Input area - 所有控件都在输入框里 */}
        <div className="p-3">
          <div className="rounded-2xl border" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-primary)' }}>
            {/* Textarea */}
            <div className="px-3 pt-2 relative">
              {/* 上下文使用百分比 */}
              {contextUsage.contextWindow > 0 && (
                <div
                  className="absolute top-1 right-3 text-xs px-1.5 py-0.5 rounded transition-colors"
                  style={{
                    background: isWorking ? 'var(--bg-secondary)' : contextUsage.percentage > 80 ? 'var(--error-soft)' : contextUsage.percentage > 50 ? 'var(--warning-soft)' : 'var(--success-soft)',
                    color: isWorking ? 'var(--text-secondary)' : contextUsage.percentage > 80 ? 'var(--error)' : contextUsage.percentage > 50 ? 'var(--warning)' : 'var(--success)',
                    cursor: isWorking || contextUsage.percentage < 50 ? 'default' : 'pointer'
                  }}
                  title={isWorking ? '任务进行中...' : `上下文使用: ${contextUsage.inputTokens.toLocaleString()} / ${contextUsage.contextWindow.toLocaleString()}`}
                  onClick={() => handleContextClick()}
                >
                  {isWorking ? '处理中...' : `${contextUsage.percentage}%`}
                  {!isWorking && contextUsage.percentage > 50 && ' ⚠️'}
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.txt,.json,.js,.ts,.jsx,.tsx,.py,.html,.css,.zip,.rar,.7z,.tar,.gz,.tgz,.bz2"
                onChange={handleFileSelect}
                className="hidden"
              />
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onFocus={() => {
                  setTimeout(() => scrollToBottom('auto'), 300)
                }}
                placeholder={splitAnalyzing ? '正在分析任务，请稍候...' : isStarting ? 'Agent启动中，请稍候...' : isWorking ? '任务进行中，请等待完成...' : isRestoringMemory ? '正在恢复记忆，请稍等...' : sendMode === 'split' ? '描述需要拆分的任务，系统将自动分析并行执行...' : '输入消息...'}
                disabled={isWorking || isStarting || isRestoringMemory || splitAnalyzing}
                className="w-full bg-transparent text-sm resize-none focus:outline-none"
                style={{ color: 'var(--text-primary)', minHeight: 40, maxHeight: 120, opacity: (isWorking || isStarting || isRestoringMemory || splitAnalyzing) ? 0.5 : 1, touchAction: 'manipulation' } as React.CSSProperties}
                rows={1}
              />
            </div>
            {/* 底部工具栏 */}
            <div className="flex items-center gap-1 px-2 pb-2">
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading || isWorking || isStarting || splitAnalyzing}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: 'var(--text-muted)', opacity: (uploading || isWorking || isStarting || splitAnalyzing) ? 0.4 : 1 }}
                title="上传文件"
              >
                {uploading
                  ? <span className="animate-spin inline-block"><Paperclip size={16} /></span>
                  : <Paperclip size={16} />
                }
              </button>
              <button
                onClick={() => setShowComponentLib(!showComponentLib)}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: showComponentLib ? 'var(--accent-primary)' : 'var(--text-muted)' }}
                title="组件库"
              >
                <Blocks size={16} />
              </button>
              <button
                onClick={() => setShowTemplatePanel(!showTemplatePanel)}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: showTemplatePanel ? 'var(--accent-primary)' : 'var(--text-muted)' }}
                title="Prompt 模板"
              >
                <FileText size={16} />
              </button>
              <button
                onClick={() => setShowDesignSystem(!showDesignSystem)}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: showDesignSystem ? 'var(--accent-primary)' : 'var(--text-muted)' }}
                title="设计系统"
              >
                <Palette size={16} />
              </button>
              <button
                onClick={() => {
                  setBeautifyCode(input)
                  setShowBeautifyModal(true)
                }}
                className="p-1.5 rounded-lg transition-colors"
                style={{ color: 'var(--accent-primary)' }}
                title="AI 美化"
              >
                <Sparkles size={16} />
              </button>
              {/* Mode 按钮 */}
              <div className="relative option-popover">
                <button
                  onClick={() => setOpenPopover(openPopover === 'mode' ? null : 'mode')}
                  className="p-1.5 rounded-lg transition-colors"
                  title={`模式: ${modes.find(m => m.id === currentMode)?.name || currentMode}`}
                >
                  <Zap size={16} style={{ color: openPopover === 'mode' ? 'var(--accent-primary)' : 'var(--text-muted)' }} />
                </button>
                {openPopover === 'mode' && (
                  <div className="absolute bottom-full left-0 mb-1 rounded-lg shadow-lg py-1 min-w-[100px] z-50 option-popover"
                    style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)' }}>
                    {modes.map(mode => (
                      <button key={mode.id}
                        onClick={() => { updateOption('mode', mode.id); setOpenPopover(null) }}
                        className="w-full text-left px-3 py-1.5 text-xs hover:opacity-80"
                        style={{ color: currentMode === mode.id ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                        {currentMode === mode.id ? '✓ ' : ''}{mode.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Model 按钮 */}
              <div className="relative option-popover">
                <button
                  onClick={() => setOpenPopover(openPopover === 'model' ? null : 'model')}
                  className="p-1.5 rounded-lg transition-colors"
                  title={`模型: ${models.find(m => m.id === currentModel)?.name || '默认'}`}
                >
                  <Brain size={16} style={{ color: openPopover === 'model' ? 'var(--accent-primary)' : 'var(--text-muted)' }} />
                </button>
                {openPopover === 'model' && (
                  <div className="absolute bottom-full left-0 mb-1 rounded-lg shadow-lg py-1 min-w-[140px] max-h-[300px] overflow-y-auto z-50 option-popover"
                    style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)' }}>
                    <button
                      onClick={() => { updateOption('model', ''); setOpenPopover(null) }}
                      className="w-full text-left px-3 py-1.5 text-xs hover:opacity-80"
                      style={{ color: !currentModel ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                      {!currentModel ? '✓ ' : ''}默认模型
                    </button>
                    {models.map(model => (
                      <button key={model.id}
                        onClick={() => { updateOption('model', model.id); setOpenPopover(null) }}
                        className="w-full text-left px-3 py-1.5 text-xs hover:opacity-80"
                        style={{ color: currentModel === model.id ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                        {currentModel === model.id ? '✓ ' : ''}{model.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* Effort 按钮 */}
              {efforts.length > 0 && (
                <div className="relative option-popover">
                  <button
                    onClick={() => setOpenPopover(openPopover === 'effort' ? null : 'effort')}
                    className="p-1.5 rounded-lg transition-colors"
                    title={`推理力度: ${efforts.find(e => e.id === currentEffort)?.name || currentEffort}`}
                  >
                    <Gauge size={16} style={{ color: openPopover === 'effort' ? 'var(--accent-primary)' : 'var(--text-muted)' }} />
                  </button>
                  {openPopover === 'effort' && (
                    <div className="absolute bottom-full left-0 mb-1 rounded-lg shadow-lg py-1 min-w-[80px] z-50 option-popover"
                      style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)' }}>
                      {efforts.map(effort => (
                        <button key={effort.id}
                          onClick={() => { updateOption('effort', effort.id); setOpenPopover(null) }}
                          className="w-full text-left px-3 py-1.5 text-xs hover:opacity-80"
                          style={{ color: currentEffort === effort.id ? 'var(--accent-primary)' : 'var(--text-primary)' }}>
                          {currentEffort === effort.id ? '✓ ' : ''}{effort.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="flex-1" />
              <button
                onClick={isWorking ? async () => {
                  try {
                    const res = await fetch(`${API_BASE}/sessions/${sessionId}/interrupt`, { method: 'POST' })
                    if (res.ok) {
                      onWorkingChange!(false)
                    }
                  } catch (e) {
                    console.error('中断任务失败:', e)
                  }
                } : sendMessage}
                disabled={!isWorking && (!connected || isStarting || splitAnalyzing || (input.trim() === '' && attachments.length === 0))}
                className="p-1.5 rounded-lg transition-colors"
                style={{
                  background: isWorking ? 'var(--error, #ef4444)' : 'var(--accent-primary)',
                  color: 'white',
                  opacity: (!isWorking && (!connected || isStarting || splitAnalyzing || (input.trim() === '' && attachments.length === 0))) ? 0.4 : 1
                }}
                title={isWorking ? '中断当前任务' : '发送'}
              >
                {isWorking
                  ? <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                  : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
                }
              </button>
            </div>
          </div>

          {/* Status bar */}
          <div className="mt-1.5 flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
            <div className="flex items-center gap-2">
              {connecting ? (
                <span className="loading-dots" style={{ color: 'var(--warning)' }}>
                  <span>●</span><span>●</span><span>●</span>
                </span>
              ) : (
                <span className={`status-dot ${connected ? 'connected' : 'disconnected'}`} style={{ width: 6, height: 6 }} />
              )}
              {statusMessage && (
                <span style={{ color: 'var(--accent-primary)' }}>{statusMessage}</span>
              )}
              {attachments.length > 0 && (
                <span className="flex items-center gap-0.5" style={{ color: 'var(--text-muted)' }}><Paperclip size={12} />{attachments.length}</span>
              )}
              {/* 当前选项显示 */}
              {modes.length > 0 && (
                <span style={{ color: 'var(--text-tertiary)' }}>
                  {modes.find(m => m.id === currentMode)?.name || currentMode}
                  {currentModel && <span> · {models.find(m => m.id === currentModel)?.name || currentModel}</span>}
                  {efforts.length > 0 && <span> · {efforts.find(e => e.id === currentEffort)?.name || currentEffort}</span>}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3">
              <label className="flex items-center gap-1 cursor-pointer select-none" title="拆分模式：将复杂任务拆分为多个并行子任务">
                <input
                  type="checkbox"
                  checked={sendMode === 'split'}
                  onChange={(e) => setSendMode(e.target.checked ? 'split' : 'normal')}
                  className="rounded"
                  style={{ accentColor: 'var(--accent-primary)' }}
                />
                <span>拆分</span>
              </label>
              <div className="relative" ref={workflowDropdownRef}>
                <button
                  onClick={() => {
                    if (!showWorkflowDropdown) {
                      fetch(`${API_BASE}/workflow-templates`)
                        .then(r => r.json())
                        .then(data => setWorkflowTemplates(Array.isArray(data) ? data : []))
                        .catch(() => {})
                    }
                    setShowWorkflowDropdown(!showWorkflowDropdown)
                  }}
                  className="flex items-center gap-1 text-xs cursor-pointer select-none px-1.5 py-0.5 rounded"
                  style={{ color: 'var(--text-secondary)' }}
                  title="工作流：创建多步骤编排任务"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="5" cy="6" r="3"/><circle cx="19" cy="6" r="3"/><circle cx="12" cy="18" r="3"/>
                    <line x1="7" y1="8" x2="10" y2="16"/><line x1="17" y1="8" x2="14" y2="16"/>
                  </svg>
                  工作流
                </button>
                {showWorkflowDropdown && (
                  <div className="absolute bottom-full right-0 mb-1 rounded-lg shadow-lg py-1 min-w-[160px] z-50"
                       style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)' }}>
                    <button className="w-full text-left px-3 py-1.5 text-xs hover:opacity-80"
                            style={{ color: 'var(--text-primary)' }}
                            onClick={() => { setEditingWorkflowDef(null); setShowWorkflowEditor(true); setShowWorkflowDropdown(false) }}>
                      + 新建工作流
                    </button>
                    {workflowDefs.length > 0 && (
                      <>
                        <div className="border-t my-1" style={{ borderColor: 'var(--border-subtle)' }} />
                        {workflowDefs.map((def: any) => (
                          <div key={def.id} className="flex items-center justify-between px-3 py-1.5 text-xs hover:opacity-80"
                                  style={{ color: 'var(--text-primary)' }}>
                            <button className="flex-1 text-left hover:opacity-80"
                                    onClick={() => { setEditingWorkflowDef(def); setShowWorkflowEditor(true); setShowWorkflowDropdown(false) }}>
                              {def.name}
                            </button>
                            <button className="ml-1 px-1 hover:opacity-80"
                                    style={{ color: 'var(--accent-primary)' }}
                                    title="定时执行"
                                    onClick={(e) => { e.stopPropagation(); setScheduleDef({ id: def.id, name: def.name }); setShowScheduleModal(true); setShowWorkflowDropdown(false) }}>
                              &#128337;
                            </button>
                            <button className="ml-1 px-1 hover:opacity-80"
                                    style={{ color: 'var(--error, #ef4444)' }}
                                    onClick={(e) => { e.stopPropagation(); handleDeleteWorkflowDef(def.id); }}>
                              ✕
                            </button>
                          </div>
                        ))}
                      </>
                    )}
                    {workflowTemplates.length > 0 && (
                      <>
                        <div className="border-t my-1" style={{ borderColor: 'var(--border-subtle)' }} />
                        <div className="px-3 py-1 text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>
                          模板
                        </div>
                        {workflowTemplates.map((tpl: any) => (
                          <div key={tpl.id} className="flex items-center justify-between px-3 py-1.5 text-xs hover:opacity-80"
                                  style={{ color: 'var(--text-primary)' }}>
                            <button className="flex-1 text-left hover:opacity-80"
                                    onClick={() => { handleLoadWorkflowFromTemplate(tpl.id) }}>
                              📋 {tpl.name}
                            </button>
                            <button className="ml-2 px-1 hover:opacity-80"
                                    style={{ color: 'var(--error, #ef4444)' }}
                                    onClick={(e) => { e.stopPropagation(); handleDeleteWorkflowTemplate(tpl.id); }}>
                              ✕
                            </button>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
              <span className="hidden md:inline">Shift+Enter 发送 · Enter 换行</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
