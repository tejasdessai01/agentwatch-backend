const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const winston = require('winston');

// Logger setup
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    })
  ]
});

// Initialize Express
const app = express();
const httpServer = createServer(app);

// CORS configuration
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true
}));

app.use(express.json());

// Socket.io setup
const io = new Server(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// In-memory storage (for MVP - can migrate to Redis/PostgreSQL later)
const agents = new Map();
const logs = new Map();
const costData = new Map();

// Serve frontend
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/../frontend/index.html');
});

// Health check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: Date.now(),
    agents: agents.size,
    uptime: process.uptime()
  });
});

// REST API endpoints
app.get('/api/agents', (req, res) => {
  const allAgents = Array.from(agents.values());
  res.json({ agents: allAgents });
});

app.get('/api/agents/:agentId', (req, res) => {
  const agent = agents.get(req.params.agentId);
  if (!agent) {
    return res.status(404).json({ error: 'Agent not found' });
  }
  
  const agentLogs = logs.get(req.params.agentId) || [];
  res.json({ agent, logs: agentLogs });
});

app.get('/api/cost-summary', (req, res) => {
  let totalCost = 0;
  let activeAgents = 0;
  
  agents.forEach(agent => {
    totalCost += agent.costUSD || 0;
    if (agent.status === 'running') activeAgents++;
  });
  
  // Calculate burn rate (cost in last hour)
  const oneHourAgo = Date.now() - 3600000;
  let recentCost = 0;
  
  agents.forEach(agent => {
    if (agent.startTime > oneHourAgo) {
      recentCost += agent.costUSD || 0;
    }
  });
  
  res.json({
    totalCost: parseFloat(totalCost.toFixed(4)),
    activeAgents,
    burnRate: parseFloat(recentCost.toFixed(4)),
    projectedDaily: parseFloat((recentCost * 24).toFixed(2)),
    projectedMonthly: parseFloat((recentCost * 24 * 30).toFixed(2))
  });
});

// WebSocket connection handling
io.on('connection', (socket) => {
  logger.info(`Client connected: ${socket.id}`);
  
  // Send current agent state to new connections
  socket.emit('initial:state', {
    agents: Array.from(agents.values())
  });
  
  // Agent start
  socket.on('agent:start', (data) => {
    const agent = {
      id: data.agentId,
      task: data.task || 'Unknown task',
      model: data.model || 'unknown',
      status: 'running',
      startTime: Date.now(),
      tokensUsed: 0,
      costUSD: 0,
      progress: 0,
      framework: 'openclaw'
    };
    
    agents.set(agent.id, agent);
    logs.set(agent.id, []);
    
    logger.info(`Agent started: ${agent.id} - ${agent.task}`);
    
    // Broadcast to all connected clients
    io.emit('agent:started', agent);
  });
  
  // Agent log
  socket.on('agent:log', (data) => {
    const { agentId, message, level = 'info' } = data;
    
    const logEntry = {
      message,
      level,
      timestamp: Date.now()
    };
    
    const agentLogs = logs.get(agentId) || [];
    agentLogs.push(logEntry);
    
    // Keep last 1000 logs per agent
    if (agentLogs.length > 1000) {
      agentLogs.shift();
    }
    
    logs.set(agentId, agentLogs);
    
    io.emit('agent:log', { agentId, ...logEntry });
  });
  
  // Agent tokens
  socket.on('agent:tokens', (data) => {
    const { agentId, tokens, cost } = data;
    
    const agent = agents.get(agentId);
    if (agent) {
      agent.tokensUsed = (agent.tokensUsed || 0) + tokens;
      agent.costUSD = parseFloat(((agent.costUSD || 0) + cost).toFixed(4));
      agents.set(agentId, agent);
      
      io.emit('agent:tokens', {
        agentId,
        tokensUsed: agent.tokensUsed,
        costUSD: agent.costUSD
      });
    }
  });
  
  // Agent progress
  socket.on('agent:progress', (data) => {
    const { agentId, progress } = data;
    
    const agent = agents.get(agentId);
    if (agent) {
      agent.progress = Math.max(0, Math.min(100, progress));
      agents.set(agentId, agent);
      
      io.emit('agent:progress', { agentId, progress: agent.progress });
    }
  });
  
  // Agent end
  socket.on('agent:end', (data) => {
    const { agentId, status = 'complete' } = data;
    
    const agent = agents.get(agentId);
    if (agent) {
      agent.status = status;
      agent.endTime = Date.now();
      agent.progress = status === 'complete' ? 100 : agent.progress;
      agents.set(agentId, agent);
      
      logger.info(`Agent ended: ${agentId} (${status})`);
      
      io.emit('agent:ended', {
        agentId,
        status,
        endTime: agent.endTime
      });
    }
  });
  
  // Agent kill (from dashboard)
  socket.on('agent:kill', (data) => {
    const { agentId } = data;
    
    logger.info(`Kill command received for agent: ${agentId}`);
    
    // Broadcast kill command to agent SDK
    io.emit('agent:killed', { agentId });
    
    // Update agent status
    const agent = agents.get(agentId);
    if (agent) {
      agent.status = 'killed';
      agent.endTime = Date.now();
      agents.set(agentId, agent);
      
      io.emit('agent:ended', {
        agentId,
        status: 'killed',
        endTime: agent.endTime
      });
    }
  });
  
  socket.on('disconnect', () => {
    logger.info(`Client disconnected: ${socket.id}`);
  });
});

// Start server
const PORT = process.env.PORT || 8080;
httpServer.listen(PORT, () => {
  logger.info(`🚀 AgentWatch Backend running on port ${PORT}`);
  logger.info(`📊 Dashboard ready at http://localhost:${PORT}`);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down gracefully');
  httpServer.close(() => {
    logger.info('Server closed');
    process.exit(0);
  });
});

module.exports = { app, io };
